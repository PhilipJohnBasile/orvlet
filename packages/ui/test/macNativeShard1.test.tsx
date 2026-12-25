// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU React 19 + JSDOM unit tests for Wave 1 Shard 1 UI behaviors:
// - MAC-04: represented local filename resolution and useRootPlatformEffects sync
// - MAC-09: PptxPreviewViewer contextual Print… action (reusing print-only slide HTML, keeping Cmd+P free)
// - MAC-13: Office preview bounded Quick Look thumbnail rendering + graceful fallback
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, PrintDocumentRequest } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import {
  registerFocusedLocalFile,
  resolveRepresentedLocalPath,
} from "../src/root/representedFilename.js";
import { useRootPlatformEffects } from "../src/root/useRootPlatformEffects.js";
import { TabStoreProvider, useTabStore, useTabStoreApi } from "../src/store/TabStoreProvider.js";
import { SETTINGS_TAB_ID, type TabStore } from "../src/store/tabStore.js";
import { useOrvletSessionStore } from "../src/store/orvletSessionStore.js";
import { useTemporaryChatStore } from "../src/store/temporaryChatStore.js";
import { PptxPreviewViewer } from "../src/components/ui/pptx-preview-viewer.js";
import { PreviewPaneOfficeLegacyDocContent } from "../src/previewPaneOfficeLegacyDocContent.js";

function createHost(): {
  container: HTMLElement;
  root: ReturnType<typeof createRoot>;
  dispose: () => Promise<void>;
} {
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
  const buffer = new ArrayBuffer(localSize + cdSize + 22);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let localOffset = 0;
  const offsets: number[] = [];
  for (const item of encoded) {
    offsets.push(localOffset);
    view.setUint32(localOffset, 0x04034b50, true);
    view.setUint16(localOffset + 4, 20, true);
    view.setUint16(localOffset + 8, 0, true);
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

test("MAC-04: resolveRepresentedLocalPath covers local file/root, remote, temporary, settings, and closed states", () => {
  const localTab = {
    id: "t1",
    kind: "workspace" as const,
    workspacePath: "/Users/dev/orvlet",
    label: "orvlet",
  };
  assert.equal(
    resolveRepresentedLocalPath({ activeTab: localTab, isTemporaryContext: false }),
    "/Users/dev/orvlet",
  );
  assert.equal(
    resolveRepresentedLocalPath({
      activeTab: localTab,
      isTemporaryContext: false,
      focusedLocalFile: { workspaceKey: "/Users/dev/orvlet", path: "src/index.ts" },
    }),
    "/Users/dev/orvlet/src/index.ts",
  );
  assert.equal(
    resolveRepresentedLocalPath({
      activeTab: localTab,
      isTemporaryContext: false,
      focusedLocalFile: { workspaceKey: "/Users/dev/orvlet", path: "/Users/dev/orvlet/README.md" },
    }),
    "/Users/dev/orvlet/README.md",
  );
  // Remote workspace always clears.
  assert.equal(
    resolveRepresentedLocalPath({
      activeTab: { ...localTab, remoteSessionId: "ssh-1", workspaceIdentity: "ssh://host/Users/dev/orvlet" },
      isTemporaryContext: false,
    }),
    null,
  );
  // Temporary context clears.
  assert.equal(
    resolveRepresentedLocalPath({ activeTab: localTab, isTemporaryContext: true }),
    null,
  );
  // Settings tab clears.
  assert.equal(
    resolveRepresentedLocalPath({
      activeTab: { id: SETTINGS_TAB_ID, kind: "settings", label: "settings" },
      isTemporaryContext: false,
    }),
    null,
  );
  // Closed (no active tab) clears.
  assert.equal(resolveRepresentedLocalPath({ activeTab: null, isTemporaryContext: false }), null);
  // Conversation ("No project") clears unless a local file is focused.
  assert.equal(
    resolveRepresentedLocalPath({
      activeTab: { ...localTab, workspacePurpose: "conversation" },
      isTemporaryContext: false,
    }),
    null,
  );
});

test("MAC-04: useRootPlatformEffects syncs local project/file proxy and clears on remote/temporary/settings/closed without altering document.title", async () => {
  let capturedStore: TabStore | null = null;
  const syncedPaths: Array<string | null> = [];
  const platform = {
    onFocusTab: () => () => undefined,
    onNewTab: () => () => undefined,
    onNewTask: () => () => undefined,
    onOpenWorkspace: () => () => undefined,
    onTaskNotificationClick: () => () => undefined,
    syncWindowTabs: () => undefined,
    syncWindowUnreadCount: () => undefined,
    syncActiveTaskSession: () => undefined,
    setApplicationLocale: async () => undefined,
    setRepresentedFilename: async (filePath: string | null) => {
      syncedPaths.push(filePath);
    },
  } as unknown as IPlatformService;

  testDom.window.document.title = "Running · Ship MAC-04 — Orvlet";

  function Harness() {
    capturedStore = useTabStoreApi();
    const tabs = useTabStore((s) => s.tabs);
    const activeWorkspacePath = useTabStore((s) => s.activeWorkspacePath);
    const activeWorkspaceIdentity = useTabStore((s) => s.activeWorkspaceIdentity);
    const addTab = useTabStore((s) => s.addTab);
    const activateTabByPath = useTabStore((s) => s.activateTabByPath);
    useRootPlatformEffects({
      addTab,
      setIsBootstrappingInitialWorkspace: () => undefined,
      platform,
      activateTabByPath,
      startDraftInWorkspace: () => undefined,
      startNewTaskFromActiveWorkspace: () => undefined,
      openWorkspace: () => undefined,
      openWorkspacePath: () => undefined,
      setWorkspaceActionError: () => undefined,
      isDesktop: true,
      locale: "en-US",
      tabs,
      activeWorkspacePath,
      activeWorkspaceIdentity,
      totalUnreadTaskCount: 0,
    });
    return null;
  }

  const { root, dispose } = createHost();
  await act(async () => {
    root.render(
      <TabStoreProvider>
        <Harness />
      </TabStoreProvider>,
    );
  });
  assert.ok(capturedStore);
  const tabStore = capturedStore as TabStore;
  assert.deepEqual(syncedPaths, [null]);

  let localId = "";
  let remoteId = "";
  await act(async () => {
    localId = tabStore.getState().addTab("/Users/dev/project");
    remoteId = tabStore.getState().addTab("/srv/remote-repo", {
      remoteSessionId: "ssh-42",
      workspaceIdentity: "ssh://box/srv/remote-repo",
    });
    tabStore.getState().activateTab(localId);
  });
  assert.equal(syncedPaths.at(-1), "/Users/dev/project");

  // Focusing a local file promotes proxy to that file; unregistering reverts to project root.
  let releaseFile!: () => void;
  await act(async () => {
    releaseFile = registerFocusedLocalFile({
      workspaceKey: "/Users/dev/project",
      path: "/Users/dev/project/src/main.ts",
    });
  });
  assert.equal(syncedPaths.at(-1), "/Users/dev/project/src/main.ts");

  await act(async () => {
    releaseFile();
  });
  assert.equal(syncedPaths.at(-1), "/Users/dev/project");

  // Entering a temporary chat clears proxy to null.
  await act(async () => {
    useOrvletSessionStore.getState().setActiveTaskId("/Users/dev/project", "temp-task-1");
    useTemporaryChatStore.getState().addSession({
      sessionId: "temp-task-1",
      workspacePath: "/Users/dev/project",
      discard: async () => undefined,
    });
  });
  assert.equal(syncedPaths.at(-1), null);

  await act(async () => {
    useTemporaryChatStore.getState().removeSession("temp-task-1");
    useOrvletSessionStore.getState().setActiveTaskId("/Users/dev/project", null);
  });
  assert.equal(syncedPaths.at(-1), "/Users/dev/project");

  // Switching to Settings clears proxy.
  await act(async () => {
    tabStore.getState().openSettingsTab();
  });
  assert.equal(syncedPaths.at(-1), null);

  // Switching to a remote workspace keeps proxy cleared.
  await act(async () => {
    tabStore.getState().activateTab(remoteId);
  });
  assert.equal(syncedPaths.at(-1), null);

  // Switching back to local then closing all tabs clears proxy.
  await act(async () => {
    tabStore.getState().activateTab(localId);
  });
  assert.equal(syncedPaths.at(-1), "/Users/dev/project");
  await act(async () => {
    for (const tab of [...tabStore.getState().tabs]) {
      tabStore.getState().closeTab(tab.id);
    }
  });
  assert.equal(syncedPaths.at(-1), null);

  // Status-first window title remained untouched throughout.
  assert.equal(testDom.window.document.title, "Running · Ship MAC-04 — Orvlet");

  await dispose();
});

test("MAC-09: PptxPreviewViewer shows Print… only when printDocument is available, sends chrome-free slide HTML, and never rebinds Cmd+P", async () => {
  const pptxZip = buildStoredZipBuffer([
    { name: "ppt/presentation.xml", content: '<p:presentation><p:sldSz cx="9144000" cy="5143500"/></p:presentation>' },
    {
      name: "ppt/slides/slide1.xml",
      content: '<p:sld><p:sp><p:nvSpPr><p:cNvPr id="2" name="Title 1"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Executive Summary</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
    },
    {
      name: "ppt/slides/slide2.xml",
      content: '<p:sld><p:sp><p:nvSpPr><p:cNvPr id="3" name="Title 2"/></p:nvSpPr><p:txBody><a:p><a:r><a:t>Architecture Notes</a:t></a:r></a:p></p:txBody></p:sp></p:sld>',
    },
  ]);

  const { container, root, dispose } = createHost();

  // Without platform.printDocument, Print… button is hidden.
  const noPrintPlatform = {} as unknown as IPlatformService;
  await act(async () => {
    root.render(
      <PlatformProvider platform={noPrintPlatform}>
        <PptxPreviewViewer data={pptxZip} fileName="/Users/me/Deck.pptx" labels={PPTX_LABELS} />
      </PlatformProvider>,
    );
  });
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 10)));
  assert.equal(container.querySelector('[data-testid="pptx-print-document"]'), null);

  // With platform.printDocument, Print… button renders and prints standalone slide HTML.
  const requests: PrintDocumentRequest[] = [];
  const printPlatform = {
    printPageToPdf: async () => ({ success: true, data: new ArrayBuffer(4) }),
    saveFile: async () => ({ success: true, path: "/Users/me/Deck.pdf" }),
    printDocument: async (req?: PrintDocumentRequest) => {
      if (req) requests.push(req);
      // Temporary print host must already be disposed before native Print runs.
      assert.equal(testDom.window.document.body.querySelector("[data-orvlet-pptx-print-host]"), null);
      return { success: true };
    },
  } as unknown as IPlatformService;

  await act(async () => {
    root.render(
      <PlatformProvider platform={printPlatform}>
        <PptxPreviewViewer data={pptxZip} fileName="/Users/me/Deck.pptx" labels={PPTX_LABELS} />
      </PlatformProvider>,
    );
  });
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 10)));

  const printButton = container.querySelector<HTMLButtonElement>('[data-testid="pptx-print-document"]');
  assert.ok(printButton, "Print… button renders when platform.printDocument is available");

  // Pressing Cmd+P does NOT trigger printDocument (Cmd+P remains Quick Open File).
  const rootDiv = container.querySelector<HTMLElement>('[data-testid="macos-office-preview-pptx"]')!;
  await act(async () => {
    rootDiv.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "p", metaKey: true, bubbles: true }));
  });
  assert.equal(requests.length, 0);

  // Clicking contextual Print… sends clean print-only slide HTML without workbench chrome.
  await act(async () => {
    printButton.click();
    const deadline = Date.now() + 1_000;
    while (requests.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.title, "Deck.pptx");
  const html = requests[0]?.html ?? "";
  assert.ok(html.includes("Executive Summary"));
  assert.ok(html.includes("Architecture Notes"));
  assert.ok(html.includes("print-color-adjust:exact"));
  assert.ok(!html.includes("Open in macOS Quick Look"), "print HTML excludes workbench chrome");

  await dispose();
});

test("MAC-13: PreviewPaneOfficeLegacyDocContent renders bounded Quick Look thumbnail and falls back gracefully", async () => {
  const { container, root, dispose } = createHost();
  const sampleDocBytes = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).buffer;
  const thumbRequests: Array<{ path: string; maxEdgePx?: number }> = [];

  const withThumbPlatform = {
    localFileAction: async () => ({ ok: true }),
    getLocalQuickLookThumbnail: async (req: { path: string; maxEdgePx?: number }) => {
      thumbRequests.push(req);
      return {
        ok: true,
        dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        width: 320,
        height: 420,
      };
    },
  } as unknown as IPlatformService;

  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={withThumbPlatform}>
          <PreviewPaneOfficeLegacyDocContent
            buffer={sampleDocBytes}
            errorMessage="Failed"
            sourcePath="/Users/me/Brief.doc"
          />
        </PlatformProvider>
      </OrvletIntlProvider>,
    );
  });
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 10)));

  assert.deepEqual(thumbRequests, [{ path: "/Users/me/Brief.doc", maxEdgePx: 512 }]);
  const img = container.querySelector<HTMLImageElement>('[data-testid="office-quick-look-thumbnail"] img');
  assert.ok(img, "renders Quick Look thumbnail image");
  assert.equal(img.getAttribute("src"), "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(img.getAttribute("width"), "320");
  assert.equal(img.getAttribute("height"), "420");
  assert.ok(
    container.querySelector('[data-testid="office-open-quick-look"]'),
    "keeps Open in macOS Quick Look button intact",
  );

  // When Quick Look thumbnail fails, gracefully falls back to summary card without thumbnail.
  const failingThumbPlatform = {
    localFileAction: async () => ({ ok: true }),
    getLocalQuickLookThumbnail: async () => ({ ok: false, error: "unavailable" }),
  } as unknown as IPlatformService;

  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={failingThumbPlatform}>
          <PreviewPaneOfficeLegacyDocContent
            buffer={sampleDocBytes}
            errorMessage="Failed"
            sourcePath="/Users/me/Legacy.doc"
          />
        </PlatformProvider>
      </OrvletIntlProvider>,
    );
  });
  await act(async () => await new Promise((resolve) => setTimeout(resolve, 10)));

  assert.equal(container.querySelector('[data-testid="office-quick-look-thumbnail"]'), null);
  assert.match(container.textContent ?? "", /Legacy\.doc/u);
  assert.ok(container.querySelector('[data-testid="office-open-quick-look"]'));

  await dispose();
});
