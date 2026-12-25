# macOS Native Preview and Renderer UI Diet

## Goal

Replace four heavyweight browser WASM/WebGL renderer subsystems (~14+ MB in `app.asar`) in `@orvlet/ui` with slim, zero-dependency, macOS-native replacements while keeping every public TypeScript export and caller contract intact so zero downstream components break:

1. **Office Preview (`PreviewPaneOfficeContent`, `PreviewPaneOfficeXlsxContent`, `PreviewPaneOfficeDocxContent`, `PreviewPaneOfficeLegacyDocContent`, `PptxPreviewViewer`, `pptxRendererPreviewEngine`)** — replaces third-party WASM/DOM Office libraries (`@extend-ai/react-xlsx`, `@extend-ai/react-docx`, `docx-preview`, `@aiden0z/pptx-renderer`) with a zero-dependency macOS Quick Look preview surface and lightweight OOXML ZIP/XML metadata inspector.
2. **Voice Avatar VRM (`VoiceAvatarVrm`, `voiceAvatarVrm`)** — removes `three` and `@pixiv/three-vrm` WebGL imports while keeping pure pose-to-expression math (`vrmAvatarFrame`, `VRM_DRIVEN_EXPRESSIONS`) and rendering a lightweight 2D SVG character bust (or notifying `onFailed()` when `checkVoiceAvatarCharacter` rejects invalid character bytes).
3. **Places Basemap (`PlacesBasemap`, `placesBasemapLoader`, `maplibre.worker`)** — removes `maplibre-gl` and its WebGL worker bundle, rendering an accessible, zero-dependency interactive SVG coordinate map with itinerary route lines, keyboard-navigable place pins, Host pack attribution validation, and an **Open in Apple Maps** (`https://maps.apple.com/?ll=<lat>,<lon>&q=<name>`) action.
4. **PDF Viewer (`PdfViewer`, `pdfJsAssets`)** — removes `pdfjs-dist` and `react-pdf` imports, rendering PDFs via Electron/macOS Chromium's built-in PDF viewer (`<iframe title=... src={blobUrl}#page=...&zoom=...>`) with bounded range-source assembly, deterministic `URL.revokeObjectURL` cleanup on unmount, page/zoom toolbar controls, `requestedPage` navigation, and `PdfRegionOverlay` (`regions` + `onRegionDrawn`).

## Ownership and Boundaries

- **Single state owners:**
  - `PreviewPaneOfficeContent` and `PptxPreviewViewer` own only local view state (active sheet/slide index, zoom percentage, selection/comment draft state) and read bytes passed from the preview pane or artifact caller. They never access the filesystem directly; native Quick Look and default-application launches go exclusively through `useOptionalPlatform()` (`IPlatformService.localFileAction`, `previewLocalFile`, `openExternalFile`).
  - `VoiceAvatarVrm` reads the shared `VoiceAvatarSource` via `useSyncExternalStore`, validates bytes with `@orvlet/shared`'s `checkVoiceAvatarCharacter`, maps poses via `vrmAvatarFrame`, and delegates failure recovery to `onFailed()`.
  - `PlacesBasemap` reads `points`, `route`, `preference`, and optional `BasemapTileService` (`describeMapTilePack`) passed by `InteractiveAnswerPlaces`, keeping selection and itinerary ownership in `InteractiveAnswerPlaces`.
  - `PdfViewer` owns the requested page, display scale and Blob URL lifecycle. PDFium handles scrolling and document jumps internally. Its current page is private, so the toolbar reflects the last requested page. An ordinary window or pane resize must preserve a mounted viewer and its scroll position.
- On Electron both docked and popped-out PDF links use Main's navigation policy. `will-navigate`, `will-frame-navigate` and `setWindowOpenHandler` can hand off credential-free HTTP(S) and mailto links. Other external destinations are blocked. The OrvletMac host uses `NavigationPolicy` and `WKNavigationDelegate`.
- **Preserved TypeScript contracts:**
  - `PreviewPaneOfficeContent`, `PreviewPaneOfficeXlsxContent`, `PreviewPaneOfficeDocxContent`, `PreviewPaneOfficeLegacyDocContent` retain their exact component names and prop types.
  - `PptxPreviewViewer`, `PptxPreviewViewerLabels`, and `pptxRendererPreviewEngine` (`PresentationPreviewEngine`) retain their exact signatures, slide element model compatibility, reference navigation toasts, and `printPageToPdf` + `saveFile` export path.
  - `VoiceAvatarVrm` and `vrmAvatarFrame` / `VRM_DRIVEN_EXPRESSIONS` / `VrmDrivenExpression` / `VrmAvatarFrame` retain their exact exports and `data-testid` / `data-vrm-expression-*` attributes.
  - `PlacesBasemap`, `BasemapPoint`, `BasemapTileService`, and `loadMapLibre` retain their exact exports so `InteractiveAnswerPlaces` compiles and operates without modification.
  - `PdfViewer`, `PdfViewerProps`, `PdfViewerLabels`, `PdfViewerSource`, `PdfViewerRangeSource`, `pdfExternalHref`, and `createPdfJsDocumentOptions` retain their exact exports.

## Subsystem Behavior and Failure Semantics

### 1. Office Quick Look & Lightweight OOXML Metadata Preview

- Displays the document file name, semantic Office format badge (`Spreadsheet`, `Document`, `Presentation`), formatted byte count, and a lightweight zero-dependency OOXML ZIP/XML summary (sheet names/count for `.xlsx`/`.xlsm`, extracted document title and text paragraphs for `.docx`, slide count/dimensions and slide text outline for `.pptx`, or a clean binary summary for legacy OLE `.doc`/`.xls` and synthetic buffers).
- Exposes **Open in macOS Quick Look** (wired to `platform.localFileAction("quick-look", sourcePath)` or `platform.previewLocalFile(sourcePath)`) and **Open in Default App** (wired to `platform.localFileAction("open", sourcePath)` or `platform.openExternalFile(sourcePath)`). Controls disable cleanly when no local path or desktop `IPlatformService` binding is present.
- Corrupted or non-ZIP payloads never crash the renderer; explicit caller `error` props render an `alert` error state, while unparseable binary payloads fall back to a clear Quick Look guidance message.
- **Contextual native `Print…` dialog (`PlatformChannels.PrintDocument`)**:
  - Electron Main (`packages/desktop/src/main/desktopPrintDocument.ts`) handles `orvlet:print-document` with per-sender concurrency protection (`error: "print_in_progress"`). When `html` is provided, Main validates size bounds (max 10 MiB), strips `<script>` elements defensively, injects a strict offline Content-Security-Policy (`default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;`), renders the print-only document in a dedicated hidden offscreen `BrowserWindow` (`sandbox: true`, `javascript: false`, `nodeIntegration: false`, `disableDialogs: true`, popups/navigations denied), and invokes `webContents.print({ silent: false, printBackground: true })`, returning `{ success, cancelled, error }` and always destroying the temporary window in `finally`. When `html` is omitted, Main prints the sender window directly with `{ silent: false, printBackground: true }`.
  - `PptxPreviewViewer` exposes a contextual **Print…** toolbar button right beside Export PDF only when `platform.printDocument` is available. It reuses `renderPresentationToPrintHost` to produce a standalone print-only slide HTML document with zero workbench chrome, selectable text, `@page` slide dimensions, and exact background colors (`print-color-adjust: exact`), disposing the temporary DOM mount before invoking `platform.printDocument`. Global `⌘P` remains Quick Open File and is never rebound.

### 2. Lightweight 2D Voice Avatar VRM Fallback

- Validates `bytes` synchronously via `checkVoiceAvatarCharacter(bytes)`. Invalid, truncated, or non-VRM bytes set `data-avatar-vrm="failed"` and invoke `onFailed()` in an effect so `VoiceConversationPanel` falls back to the 2D face with its status message.
- Valid VRM bytes render a zero-dependency 2D SVG character bust driven by `avatarPose` and `vrmAvatarFrame(pose)`, reflecting viseme shapes (`aa`, `ih`, `ou`), sentence emotion (`happy`, `sad`, `surprised`, `relaxed`, `neutral`), `blink`, and head `pitch`/`roll`, while honouring `reducedMotion` (no `requestAnimationFrame` loop when reduced motion is active).

### 3. Zero-Dependency SVG Places Basemap + Apple Maps Link

- Validates local tile pack metadata through `service.describeMapTilePack` when `preference.kind === "pack"`, calling `onFail(basemapFailureReason(...))` if the pack cannot be read and `onReady(attribution)` when ready. Makes zero network requests.
- Projects coordinates onto a responsive SVG schematic canvas with subtle graticule lines, renders the dashed itinerary `<polyline>` (`data-places-route`), and plots accessible `<button data-places-point>` markers respecting `shown`, `selected`, `stop`, click selection (`onSelect`), and Left/Right Arrow roving focus.
- Renders an **Open in Apple Maps** link (`https://maps.apple.com/?ll=<lat>,<lon>&q=<encodedName>`, with `target="_blank"` and `rel="noopener noreferrer"`) targeting the selected place (or first visible place), using Apple's universal HTTPS URL so macOS opens Apple Maps while passing Electron's strict `http:`/`https:`/`mailto:` allowlist and working on non-Apple web browsers.

### 4. Native Chromium/macOS PDF Viewer + Region Overlay

Keep a mounted PDF iframe alive while its visible, active pane resizes. This applies to a
PDF tab and to a local file recognized as a PDF. The native viewer owns internal links,
its current page and the scroll offset within that page. Remounting the iframe resets
these values even if the toolbar page number stays the same. Continue deferring inactive
tabs, hidden panes and initial PDF loads while the window resizes.

- Resolves `string` URLs, `data:application/pdf` URLs, `Blob`, `ArrayBuffer`, `Uint8Array`, and `PdfViewerRangeSource` (streaming bounded 256 KiB slices via `requestRange`) into a safe PDF URL (`blob:` or caller URL) without detaching caller `ArrayBuffer` instances.
- Every created `blob:` URL is revoked via `URL.revokeObjectURL` when `source` changes or `PdfViewer` unmounts.
- Renders the document in `<iframe title=... src="{url}#page={pageNumber}&zoom={zoomPercent}">` with toolbar controls (`previousPage`, `nextPage`, `pageInput`, `zoomOut`, `zoomIn`), Arrow Left/Right keyboard paging, Cmd/Ctrl+wheel zoom, `requestedPage` jumps, and `PdfRegionOverlay` (`data-testid="pdf-region-overlay"`, `data-testid="pdf-region-box"`, `onRegionDrawn`).
- Empty inputs render `labels.noData`; failed range reads or iframe load errors invoke `onLoadError` and render `labels.loadError`.

The compatibility helper `pdfExternalHref` accepts only credential-free HTTP(S). Verify the actual shell policy separately, including active refusal of unsafe destinations on both PDF surfaces. Ignore missing or non-text caret offsets when sampling a reading anchor.

## Verification Scope

- Check docked and popped-out PDF annotations through Main. Confirm the PDF page boundary stays at the same pixel after resizing a scrolled preview. On the built web entry, test React removal and insertion with displaced text nodes, with unguarded failures as controls. Electron does not install this browser translation guard.

- Static zero-import verification across modified renderer modules (`@extend-ai/react-xlsx`, `@extend-ai/react-docx`, `docx-preview`, `@aiden0z/pptx-renderer`, `three`, `@pixiv/three-vrm`, `maplibre-gl`, `pdfjs-dist`, `react-pdf`).
- Pure-CPU React 19 + JSDOM unit and component tests: `packages/ui/test/macos-ui-diet.test.tsx`, `packages/ui/test/previewPaneOfficeRouting.row17.test.tsx`, `packages/ui/test/voiceAvatarVrm.row1629.test.tsx`, `packages/ui/test/placesBasemap.test.tsx`, and `packages/ui/test/pdfLinks.row3304.test.tsx`.
- Repository gates: `pnpm typecheck`, `pnpm run lint`, `pnpm run architecture:check`, `pnpm run spec:lint`, and `node scripts/check-english-source.mjs`.
- Unrun in pure-CPU verification: live packaged Electron window launch, macOS Quick Look sheet display, Apple Maps app handoff, and Chromium PDFium paint inspection.
