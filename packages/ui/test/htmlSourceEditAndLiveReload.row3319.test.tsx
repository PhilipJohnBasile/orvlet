// CPU-only verification for row #3319 (specs/design-mode.md & specs/browser-local-servers.md):
// 1. Zero-dependency byte-exact HTML structural-path patcher (`htmlSourceEdit.ts`) + SHA-256 guard.
// 2. ID-less structural-path fallback in `DesignDirectEdit.tsx`.
// 3. Two-rAF element screenshot helper (`browserElementScreenshot.ts`) & PNG/PDF page export (`browserPageExport.ts`).
// 4. Scoped browser file live reload (`useBrowserFileLiveReload.ts`): 200-file / 16-dir caps,
//    mtime:size:fnv1a fingerprinting, 300ms debounce, visibility deferral, and scroll restoration.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { usesSharedBrowserProfile } from "../src/lib/browserPreviewUrl.js";
import { createHash } from "node:crypto";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IFileService, IFileWatcherService } from "@orvlet/services";
import type { FileWatchEvent } from "@orvlet/shared";
import {
  applyHtmlSourceEdit,
  computeHtmlSourceSha256,
  locateHtmlRootCssVariable,
  locateHtmlSourceElement,
  mergeHtmlStyleDeclarations,
  type HtmlSourcePath,
} from "../src/design-canvas/htmlSourceEdit.js";
import {
  DESIGN_EDIT_SCRIPT,
  applyDesignDirectEditToSource,
  parseDesignEditMessage,
} from "../src/design-canvas/DesignDirectEdit.js";
import {
  READ_VIEWPORT_AFTER_PAINT_SCRIPT,
  captureBrowserElementScreenshot,
} from "../src/browser-use/browserElementScreenshot.js";
import {
  browserExportFileName,
  canExportBrowserPage,
  exportBrowserPage,
} from "../src/browser-use/browserPageExport.js";
import {
  LIVE_RELOAD_DEBOUNCE_MS,
  MAX_TRACKED_RESOURCES,
  MAX_WATCHED_DIRECTORIES,
  collectLiveReloadResourcePaths,
  decodeBrowserLocalPreviewUrl,
  fileUrlToLocalPath,
  fingerprintLiveReloadResources,
  fnv1aHash,
  isLiveReloadResourceChange,
  resolveLiveReloadWatchDirectories,
  useBrowserFileLiveReload,
  type BrowserLiveReloadWebview,
} from "../src/browser-use/useBrowserFileLiveReload.js";

const SAMPLE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <link rel="stylesheet" href="app.css">
    <style>
      /* keep comment --accent: #000000; */
      :root {
        --accent: #2563eb;
        --spacing: 16px !important;
        --theme-bg: #ffffff;
      }
      .dark {
        --theme-bg: #111111;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --media-only: #222222;
        }
      }
    </style>
    <!-- <style>:root { --accent: #ff0000; }</style> -->
    <script>const decoy = "<div class='fake'><p>not real</p></div>";</script>
  </head>
  <body>
    <header class="top" data-expr="a > b && 'c'">
      <img src="logo.png" alt="Logo">
      <br>
      <svg viewBox="0 0 10 10"><rect width="10" height="10" /></svg>
      <h1 class="hero-title" style="/* lead */ color: #111; font-size: 24px">Welcome Home</h1>
    </header>
    <main>
      <p class="copy">Fresh <strong>bread</strong> daily</p>
      <p class="plain" style="color: red !important; padding-top: 8px !important">Plain text</p>
      <button id="cta" class="primary">Buy Now</button>
    </main>
  </body>
</html>`;

test("computeHtmlSourceSha256 matches Node crypto SHA-256 across ASCII, Unicode, and empty strings", () => {
  for (const sample of ["", "hello world", SAMPLE_HTML, "Caf\u00e9 \u2615 \u2014 \u65e5\u672c\u8a9e \u2014 \ud83d\ude80"]) {
    const expected = createHash("sha256").update(sample, "utf8").digest("hex");
    assert.equal(computeHtmlSourceSha256(sample), expected);
  }
});

test("htmlSourceEdit locates ID-less elements past scripts, styles, comments, void elements, and quoted attrs, keeping unrelated bytes verbatim", () => {
  const h1Path: HtmlSourcePath = {
    steps: [
      { tag: "body", index: 1, siblings: 2 },
      { tag: "header", index: 0, siblings: 2 },
      { tag: "h1", index: 3, siblings: 4 },
    ],
    id: null,
    className: "hero-title",
  };
  const loc = locateHtmlSourceElement(SAMPLE_HTML, h1Path);
  assert.ok(loc);
  assert.equal(loc.tag, "h1");
  assert.equal(loc.text?.value, "Welcome Home");
  assert.equal(loc.style?.value, "/* lead */ color: #111; font-size: 24px");

  // Sibling mismatch or class mismatch returns null (refuses to edit wrong element)
  assert.equal(
    locateHtmlSourceElement(SAMPLE_HTML, {
      steps: [
        { tag: "body", index: 1, siblings: 2 },
        { tag: "header", index: 0, siblings: 3 },
        { tag: "h1", index: 3, siblings: 4 },
      ],
    }),
    null,
  );
  assert.equal(locateHtmlSourceElement(SAMPLE_HTML, { ...h1Path, className: "wrong" }), null);

  // Byte-exact inline style + text edit preserves CSS comment and every unrelated byte
  const sha = computeHtmlSourceSha256(SAMPLE_HTML);
  const res = applyHtmlSourceEdit(
    SAMPLE_HTML,
    {
      type: "element",
      path: h1Path,
      styles: { "font-size": "32px", opacity: "0.9" },
      text: "Hello <World> & Friends",
    },
    { expectedSha256: sha },
  );
  assert.equal(res.ok, true);
  if (res.ok) {
    const expected = SAMPLE_HTML.replace(
      'style="/* lead */ color: #111; font-size: 24px">Welcome Home',
      'style="/* lead */ color: #111; font-size: 32px; opacity: 0.9">Hello &lt;World&gt; &amp; Friends',
    );
    assert.equal(res.content, expected);
    assert.equal(res.beforeSha256, sha);
    assert.equal(res.afterSha256, computeHtmlSourceSha256(expected));
  }

  // Stale SHA-256 refuses write without mutating
  const stale = applyHtmlSourceEdit(
    SAMPLE_HTML,
    { type: "element", path: h1Path, text: "Stale" },
    { expectedSha256: "0".repeat(64) },
  );
  assert.equal(stale.ok, false);
  if (!stale.ok) assert.equal(stale.errorCode, "sha256_mismatch");
});

test("htmlSourceEdit refuses mixed child elements, raw-text tags, and !important cascade conflicts cleanly", () => {
  const mixedPath: HtmlSourcePath = {
    steps: [
      { tag: "body", index: 1, siblings: 2 },
      { tag: "main", index: 1, siblings: 2 },
      { tag: "p", index: 0, siblings: 3 },
    ],
    className: "copy",
  };
  const mixedRes = applyHtmlSourceEdit(SAMPLE_HTML, { type: "element", path: mixedPath, text: "Clobber?" });
  assert.equal(mixedRes.ok, false);
  if (!mixedRes.ok) assert.equal(mixedRes.errorCode, "mixed_children");

  const scriptPath: HtmlSourcePath = {
    steps: [
      { tag: "head", index: 0, siblings: 2 },
      { tag: "script", index: 3, siblings: 4 },
    ],
  };
  const scriptRes = applyHtmlSourceEdit(SAMPLE_HTML, { type: "element", path: scriptPath, text: "x" });
  assert.equal(scriptRes.ok, false);
  if (!scriptRes.ok) assert.equal(scriptRes.errorCode, "raw_text_element");

  // Direct and shorthand/longhand !important conflicts refused by default
  const importantPath: HtmlSourcePath = {
    steps: [
      { tag: "body", index: 1, siblings: 2 },
      { tag: "main", index: 1, siblings: 2 },
      { tag: "p", index: 1, siblings: 3 },
    ],
    className: "plain",
  };
  const directConflict = applyHtmlSourceEdit(SAMPLE_HTML, {
    type: "element",
    path: importantPath,
    styles: { color: "blue" },
  });
  assert.equal(directConflict.ok, false);
  if (!directConflict.ok) {
    assert.equal(directConflict.errorCode, "important_conflict");
    assert.equal(directConflict.conflicts?.length, 1);
    assert.equal(directConflict.conflicts?.[0]?.conflictingProperty, "color");
  }

  const shorthandConflict = applyHtmlSourceEdit(SAMPLE_HTML, {
    type: "element",
    path: importantPath,
    styles: { padding: "12px" },
  });
  assert.equal(shorthandConflict.ok, false);
  if (!shorthandConflict.ok) {
    assert.equal(shorthandConflict.errorCode, "important_conflict");
    assert.equal(shorthandConflict.conflicts?.[0]?.conflictingProperty, "padding-top");
  }

  // Preserve mode preserves !important AND reports the conflict metadata
  const preserved = mergeHtmlStyleDeclarations("color: red !important; padding-top: 8px !important", {
    color: "green",
    padding: "12px",
  }, { importantConflictPolicy: "preserve" });
  assert.equal(preserved.refused, false);
  assert.equal(preserved.conflicts.length, 2);
  assert.match(preserved.value, /color: green !important/u);
  assert.match(preserved.value, /padding: 12px !important/u);
});

test("htmlSourceEdit updates unambiguous :root CSS custom properties and refuses ambiguous or nested @media vars", () => {
  const accentRange = locateHtmlRootCssVariable(SAMPLE_HTML, "--accent");
  assert.equal(accentRange.ok, true);
  if (accentRange.ok) {
    assert.equal(SAMPLE_HTML.slice(accentRange.range.start, accentRange.range.end), "#2563eb");
  }

  const edited = applyHtmlSourceEdit(SAMPLE_HTML, {
    type: "css-variable",
    name: "--accent",
    value: "#16a34a",
  });
  assert.equal(edited.ok, true);
  if (edited.ok) {
    assert.equal(edited.content, SAMPLE_HTML.replace("--accent: #2563eb;", "--accent: #16a34a;"));
  }

  // Preserves !important on :root declaration
  const editedImportant = applyHtmlSourceEdit(SAMPLE_HTML, {
    type: "css-variable",
    name: "--spacing",
    value: "24px",
  });
  assert.equal(editedImportant.ok, true);
  if (editedImportant.ok) {
    assert.equal(editedImportant.content, SAMPLE_HTML.replace("--spacing: 16px !important;", "--spacing: 24px !important;"));
  }

  // Ambiguous variable declared in :root AND .dark is refused
  const ambiguous = applyHtmlSourceEdit(SAMPLE_HTML, { type: "css-variable", name: "--theme-bg", value: "#eee" });
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) assert.equal(ambiguous.errorCode, "css_var_ambiguous");

  // Variable declared only inside @media :root is refused
  const mediaOnly = applyHtmlSourceEdit(SAMPLE_HTML, { type: "css-variable", name: "--media-only", value: "#333" });
  assert.equal(mediaOnly.ok, false);
  if (!mediaOnly.ok) assert.equal(mediaOnly.errorCode, "css_var_not_in_root");
});

test("DesignDirectEdit parses and applies both [id] edits and ID-less structural-path edits", () => {
  assert.ok(DESIGN_EDIT_SCRIPT.includes("buildSourcePath"));
  assert.ok(DESIGN_EDIT_SCRIPT.includes("data-orvlet-resize"));

  // Legacy id-only message still parses and applies via [id] path
  const legacyMsg = parseDesignEditMessage('__orvlet_design_edit:{"id":"cta","type":"text","text":"Order Now"}');
  assert.deepEqual(legacyMsg, { id: "cta", type: "text", text: "Order Now" });
  const afterIdEdit = applyDesignDirectEditToSource(SAMPLE_HTML, { id: "cta" }, { type: "text", text: "Order Now" });
  assert.equal(afterIdEdit, SAMPLE_HTML.replace("Buy Now", "Order Now"));

  // ID-less message with structural sourcePath parses and applies byte-exact
  const idlessPath: HtmlSourcePath = {
    steps: [
      { tag: "body", index: 1, siblings: 2 },
      { tag: "header", index: 0, siblings: 2 },
      { tag: "h1", index: 3, siblings: 4 },
    ],
    id: null,
    className: "hero-title",
  };
  const idlessMsg = parseDesignEditMessage(
    `__orvlet_design_edit:${JSON.stringify({ sourcePath: idlessPath, type: "style", properties: { transform: "translate(10px, 20px)" } })}`,
  );
  assert.ok(idlessMsg && idlessMsg.type === "style" && !idlessMsg.id);
  const sha = computeHtmlSourceSha256(SAMPLE_HTML);
  const afterIdlessStyle = applyDesignDirectEditToSource(
    SAMPLE_HTML,
    { sourcePath: idlessPath },
    { type: "style", properties: { transform: "translate(10px, 20px)" } },
    sha,
  );
  assert.match(afterIdlessStyle, /transform: translate\(10px, 20px\)/u);

  // ID-less image replacement and delete
  const imgPath: HtmlSourcePath = {
    steps: [
      { tag: "body", index: 1, siblings: 2 },
      { tag: "header", index: 0, siblings: 2 },
      { tag: "img", index: 0, siblings: 4 },
    ],
    id: null,
  };
  const pngUri = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAHnOcQAAAAABJRU5ErkJggg==";
  const afterImg = applyDesignDirectEditToSource(SAMPLE_HTML, { sourcePath: imgPath }, { type: "image-src", src: pngUri });
  assert.equal(afterImg, SAMPLE_HTML.replace('src="logo.png"', `src="${pngUri}"`));

  const afterDelete = applyDesignDirectEditToSource(SAMPLE_HTML, { sourcePath: idlessPath }, { type: "delete" });
  assert.equal(afterDelete.includes("Welcome Home"), false);
  assert.equal(afterDelete.includes("Buy Now"), true);
});

test("browserElementScreenshot waits two rAFs before Main capture and browserPageExport exports PNG/PDF safely", async () => {
  assert.match(READ_VIEWPORT_AFTER_PAINT_SCRIPT, /requestAnimationFrame\(\(\)\s*=>\s*requestAnimationFrame/u);
  const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
  const pdfBytes = new TextEncoder().encode("%PDF-1.7\nbody");
  const capturedRequests: unknown[] = [];

  const shot = await captureBrowserElementScreenshot({
    webview: {
      getWebContentsId: () => 42,
      executeJavaScript: async (script) => {
        assert.equal(script, READ_VIEWPORT_AFTER_PAINT_SCRIPT);
        return { width: 1280, height: 720 };
      },
    },
    rect: { x: 10, y: 20, width: 100, height: 40 },
    captureGuestPage: async (req) => {
      capturedRequests.push(req);
      return { success: true, data: Uint8Array.from(pngBytes).buffer, mimeType: "image/png" };
    },
  });
  assert.ok(shot instanceof ArrayBuffer);
  assert.deepEqual(capturedRequests[0], {
    webContentsId: 42,
    format: "png",
    clip: { x: 10, y: 20, width: 100, height: 40, viewportWidth: 1280, viewportHeight: 720 },
  });

  // Filename sanitization & export eligibility
  assert.equal(browserExportFileName("  My / Report: Q4*  ", "png"), "My Report Q4.png");
  assert.equal(browserExportFileName("...hidden", "pdf"), "hidden.pdf");
  assert.equal(browserExportFileName("///...", "png"), "page.png");
  assert.equal(canExportBrowserPage("https://example.com/"), true);
  assert.equal(canExportBrowserPage("file:///tmp/index.html"), true);
  assert.equal(canExportBrowserPage(`orvlet-local-preview://${"a".repeat(64)}/file%3A%2F%2F%2Ftmp%2F/index.html`), true);
  assert.equal(canExportBrowserPage("about:blank"), false);

  // PNG export via Main capture
  const savedFiles: Array<{ suggestedName: string; byteLength: number }> = [];
  const pngExport = await exportBrowserPage({
    kind: "png",
    webview: { getWebContentsId: () => 42, getTitle: () => "Landing Page" },
    captureGuestPage: async () => ({ success: true, data: Uint8Array.from(pngBytes).buffer }),
    saveFile: async (req) => {
      savedFiles.push({ suggestedName: req.suggestedName, byteLength: req.data?.byteLength ?? 0 });
      return { success: true, path: "/tmp/Landing Page.png" };
    },
  });
  assert.deepEqual(pngExport, { status: "saved", path: "/tmp/Landing Page.png" });
  assert.deepEqual(savedFiles[0], { suggestedName: "Landing Page.png", byteLength: pngBytes.byteLength });

  // PDF export routed through Main capture
  const pdfExport = await exportBrowserPage({
    kind: "pdf",
    preferMainPdfCapture: true,
    webview: { getWebContentsId: () => 42, getTitle: () => "Deck" },
    captureGuestPage: async (req) => {
      assert.equal(req.format, "pdf");
      return { success: true, data: Uint8Array.from(pdfBytes).buffer, mimeType: "application/pdf" };
    },
    saveFile: async () => ({ success: true, path: "/tmp/Deck.pdf" }),
  });
  assert.deepEqual(pdfExport, { status: "saved", path: "/tmp/Deck.pdf" });
});

test("live reload URL decoding, caps (200 files / 16 dirs), and mtime:size:fnv1a fingerprinting detect same-size edits", async () => {
  const signedPreviewUrl = `orvlet-local-preview://${"f".repeat(64)}/${encodeURIComponent("file:///Users/dev/My%20Site/")}/index.html?x=1#s`;
  assert.equal(decodeBrowserLocalPreviewUrl(signedPreviewUrl), "file:///Users/dev/My%20Site/index.html?x=1#s");
  assert.equal(fileUrlToLocalPath(signedPreviewUrl), "/Users/dev/My Site/index.html");
  assert.equal(fileUrlToLocalPath("https://example.com/a.html"), null);

  // Cap at 200 resources and 16 directories; ignore node_modules and .git
  const manyUrls = [
    "file:///project/node_modules/pkg/index.js",
    "file:///project/.git/HEAD",
    ...Array.from({ length: 250 }, (_, idx) => `file:///project/dir${idx % 25}/asset-${idx}.css`),
  ];
  const paths = collectLiveReloadResourcePaths("/project/index.html", manyUrls);
  assert.equal(paths.length, MAX_TRACKED_RESOURCES);
  assert.equal(paths[0], "/project/index.html");
  assert.ok(paths.every((p) => !p.includes("node_modules") && !p.includes(".git")));

  const dirs = resolveLiveReloadWatchDirectories(paths);
  assert.equal(dirs.length, MAX_WATCHED_DIRECTORIES);
  assert.equal(dirs[0], "/project");

  // mtime:size:fnv1a catches same-size + preserved-mtime text changes
  let htmlContent = "<h1>AAA</h1>";
  const fakeFileService = {
    stat: async ({ path }: { path: string }) => ({ path, type: "file" as const, mtimeMs: 1000, size: 12 }),
    readTextFile: async ({ path }: { path: string }) => ({
      path,
      content: htmlContent,
      offset: 0,
      bytesRead: htmlContent.length,
      totalBytes: htmlContent.length,
      truncated: false,
      isBinary: false,
    }),
  } as unknown as IFileService;

  const initial = await fingerprintLiveReloadResources(fakeFileService, ["/project/index.html"]);
  assert.equal(initial.fingerprints.get("/project/index.html"), `1000:12:${fnv1aHash("<h1>AAA</h1>")}`);
  assert.equal(await isLiveReloadResourceChange({ dirPath: "/project" }, initial, fakeFileService), false);

  // Same byte length and same mtime, different text -> fnv1a changes -> triggers reload!
  htmlContent = "<h1>BBB</h1>";
  assert.equal(await isLiveReloadResourceChange({ dirPath: "/project" }, initial, fakeFileService), true);
});

test("useBrowserFileLiveReload debounces 300ms, ignores unrelated files, defers while hidden, and restores scroll position", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);

  const watchCalls: Array<{ path: string; recursive?: boolean }> = [];
  const listenersById = new Map<string, Set<(event: FileWatchEvent) => void>>();
  let nextId = 1;
  const watcherService: IFileWatcherService = {
    watch: async (params) => {
      watchCalls.push(params);
      const id = `w-${nextId++}`;
      listenersById.set(id, new Set());
      return { id };
    },
    unwatch: async ({ id }) => {
      listenersById.delete(id);
    },
    disposeAll: () => {
      listenersById.clear();
    },
    onDynamicChange: (id) => (listener) => {
      const set = listenersById.get(id) ?? new Set();
      set.add(listener);
      listenersById.set(id, set);
      return { dispose: () => set.delete(listener) };
    },
  };

  let cssBody = "body{color:red}";
  const fileService = {
    stat: async ({ path }: { path: string }) => ({ path, type: "file" as const, mtimeMs: 100, size: cssBody.length }),
    readTextFile: async ({ path }: { path: string }) => ({
      path,
      content: path.endsWith(".css") ? cssBody : "<h1>Site</h1>",
      offset: 0,
      bytesRead: 15,
      totalBytes: 15,
      truncated: false,
      isBinary: false,
    }),
  } as unknown as IFileService;

  const domReadyListeners = new Set<() => void>();
  const executedScripts: string[] = [];
  let reloadCount = 0;
  const fakeWebview: BrowserLiveReloadWebview = {
    reload: () => {
      reloadCount += 1;
    },
    executeJavaScript: async (code: string) => {
      executedScripts.push(code);
      if (code.includes("window.scrollX")) return { x: 25, y: 420 };
      if (code.includes("document.querySelectorAll")) {
        return ["file:///site/index.html", "file:///site/styles.css", "file:///other/blocked.css"];
      }
      return true;
    },
    addEventListener: (_type, listener) => {
      domReadyListeners.add(listener);
    },
    removeEventListener: (_type, listener) => {
      domReadyListeners.delete(listener);
    },
  };

  const emitWatch = (event: FileWatchEvent) => {
    for (const set of listenersById.values()) {
      for (const listener of set) listener(event);
    }
  };

  const verifyResources = async (urls: string[]) => urls.filter((url) => url.startsWith("file:///site/"));
  const Harness = ({ visible }: { visible: boolean }) => {
    useBrowserFileLiveReload({
      currentUrl: "file:///site/index.html",
      verifyResources,
      enabled: true,
      fileService,
      fileWatcherService: watcherService,
      isVisible: visible,
      webview: fakeWebview,
    });
    return null;
  };

  try {
    await act(async () => root.render(<Harness visible={true} />));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });

    // Watches only /site non-recursively
    assert.deepEqual(watchCalls, [{ path: "/site", recursive: false }]);

    // Unrelated sibling file does NOT reload
    await act(async () => {
      emitWatch({ dirPath: "/site", changedPath: "/site/unrelated.log" });
      await new Promise((resolve) => setTimeout(resolve, LIVE_RELOAD_DEBOUNCE_MS + 40));
    });
    assert.equal(reloadCount, 0);

    // Two rapid edits to tracked CSS coalesce into a single debounced reload + scroll restoration
    cssBody = "body{color:blue}";
    await act(async () => {
      emitWatch({ dirPath: "/site", changedPath: "/site/styles.css" });
      await new Promise((resolve) => setTimeout(resolve, 60));
      emitWatch({ dirPath: "/site", changedPath: "/site/styles.css" });
      await new Promise((resolve) => setTimeout(resolve, LIVE_RELOAD_DEBOUNCE_MS + 60));
    });
    assert.equal(reloadCount, 1);

    // Fire dom-ready after reload -> scroll restore script runs with (25, 420)
    await act(async () => {
      for (const listener of [...domReadyListeners]) listener();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.ok(executedScripts.some((script) => script.includes("window.scrollTo(25, 420)")));

    // Hidden tab defers reload until visible again
    await act(async () => root.render(<Harness visible={false} />));
    cssBody = "body{color:green}";
    await act(async () => {
      emitWatch({ dirPath: "/site", changedPath: "/site/styles.css" });
      await new Promise((resolve) => setTimeout(resolve, LIVE_RELOAD_DEBOUNCE_MS + 60));
    });
    assert.equal(reloadCount, 1, "must not reload while hidden");

    await act(async () => root.render(<Harness visible={true} />));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    assert.equal(reloadCount, 2, "must flush deferred reload once visible");
  } finally {
    await act(async () => root.unmount());
  }
});

test("a restored human tab uses the same shared profile as a newly created tab", () => {
  assert.equal(usesSharedBrowserProfile(undefined, false), true);
  assert.equal(usesSharedBrowserProfile("persist:orvlet-embedded-browser", false), true);
  assert.equal(usesSharedBrowserProfile("persist:orvlet-embedded-browser", true), false);
  assert.equal(usesSharedBrowserProfile("temporary", false), false);
  assert.equal(usesSharedBrowserProfile("persist:another", false), false);
});
