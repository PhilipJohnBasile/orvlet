// specs/document-comparison.md
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Event } from "@orvlet/rpc";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService, WorkspaceFileEntry } from "@orvlet/shared";
import { ArtifactOpenerProvider } from "../src/artifacts/ArtifactOpenerContext.js";
import { DocumentComparisonDialog } from "../src/document-comparison/DocumentComparisonDialog.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useRemoteWorkspaceSessionStore } from "../src/store/remoteWorkspaceSessionStore.js";
import { testDom } from "./domGlobals.js";

const files: WorkspaceFileEntry[] = [
  { name: "one.txt", path: "/project/one.txt", relativePath: "one.txt", type: "file" },
  { name: "two.txt", path: "/project/two.txt", relativePath: "two.txt", type: "file" },
];

function setupRoot() {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  return { root, container };
}

async function flush(delay = 0) {
  await act(async () => new Promise((resolve) => setTimeout(resolve, delay)));
}

function setTextValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    element instanceof testDom.window.HTMLTextAreaElement
      ? testDom.window.HTMLTextAreaElement.prototype
      : testDom.window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  element.dispatchEvent(new testDom.window.Event("change", { bubbles: true }));
}

function mount(root: Root, services: IServiceAccessor, platform: IPlatformService, onOpenSource?: (source: import("../src/lib/codeViewer.js").FileCodeViewerSource) => void) {
  root.render(
    <PlatformProvider platform={platform}>
      <ServiceProvider services={services}>
        <TabStoreProvider>
          <OrvletIntlProvider>
            <ArtifactOpenerProvider
              available={false}
              taskId={null}
              workspacePath="/project"
              onOpen={() => {}}
            >
              <DocumentComparisonDialog
                open
                onOpenChange={() => {}}
                workspacePath="/project"
                taskId={null}
                onOpenSource={onOpenSource}
              />
            </ArtifactOpenerProvider>
          </OrvletIntlProvider>
        </TabStoreProvider>
      </ServiceProvider>
    </PlatformProvider>,
  );
}

function serviceView() {
  return {
    revision: 1,
    preferredSelection: { providerId: "local", modelId: "test-model" },
    providers: [
      {
        providerId: "local",
        providerName: "Local",
        models: [{ modelId: "test-model", config: {} }],
      },
    ],
  };
}

test("dialog processes selected files in order and exports the visible comparison as CSV", async () => {
  const { root, container } = setupRoot();
  const calls: string[] = [];
  let savedCsv = "";
  const opened: import("../src/lib/codeViewer.js").FileCodeViewerSource[] = [];
  const services = {
    fileService: {
      async searchWorkspaceFiles() {
        return files;
      },
    },
    modelSelectionService: {
      onDidChange: Event.None,
      async getView() {
        return serviceView();
      },
    },
    documentComparisonService: {
      async getAvailability() {
        return { available: true as const };
      },
      async suggestColumns() {
        return ["Price"];
      },
      async extractRow(params: { filePath: string }) {
        calls.push(params.filePath);
        if (params.filePath === "one.txt") throw new Error("The model did not return a row.");
        return { filePath: params.filePath, values: ["$20"], truncated: false };
      },
      async cancel() {},
      async saveTable() {
        return { path: "/private/comparison.md", title: "Document comparison" };
      },
    },
  } as unknown as IServiceAccessor;
  const platform = {
    async saveFile(payload: { data: ArrayBuffer; suggestedName: string }) {
      savedCsv = new TextDecoder().decode(payload.data);
      assert.equal(payload.suggestedName, "document-comparison.csv");
      return { success: true, path: "/tmp/document-comparison.csv" };
    },
    async writeClipboardText() {},
  } as unknown as IPlatformService;
  useRemoteWorkspaceSessionStore.setState({
    baseServices: null,
    sessionsById: {},
    sessionIdByWorkspacePath: {},
    sessionIdByWorkspaceIdentity: {},
  });

  try {
    await act(async () => mount(root, services, platform, source => opened.push(source)));
    await flush(180);

    const one = testDom.window.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Select one.txt"]',
    );
    const two = testDom.window.document.querySelector<HTMLButtonElement>(
      'button[aria-label="Select two.txt"]',
    );
    assert.ok(one);
    assert.ok(two);
    await act(async () => {
      one.click();
      two.click();
    });
    const columns = testDom.window.document.querySelector<HTMLTextAreaElement>(
      "#document-comparison-columns",
    );
    assert.ok(columns);
    await act(async () => setTextValue(columns, "Price"));
    await flush();

    const compare = [...testDom.window.document.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Compare",
    );
    assert.ok(compare);
    await act(async () => compare.click());
    await flush();
    await flush();

    assert.deepEqual(calls, ["one.txt", "two.txt"]);
    const table = testDom.window.document.querySelector("table");
    assert.ok(table);
    assert.match(table?.textContent ?? "", /The model did not return a row\./u);
    assert.match(table?.textContent ?? "", /\$20/u);
    const sourceLink = table.querySelector<HTMLButtonElement>('button[aria-label="Open source two.txt"]');
    assert.ok(sourceLink);
    assert.equal(table.querySelector('button[aria-label="Open source one.txt"]'), null);
    await act(async () => sourceLink.click());
    assert.deepEqual(opened, [{ type: "file", title: "two.txt", path: "/project/two.txt", workspacePath: "/project" }]);
    assert.deepEqual(calls, ["one.txt", "two.txt"], "Opening a source must not rerun extraction");


    const exportButton = [
      ...testDom.window.document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((button) => button.textContent?.trim() === "Export CSV…");
    assert.ok(exportButton);
    await act(async () => {
      exportButton.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.equal(
      savedCsv,
      "File,Price,Status\r\none.txt,,Error: The model did not return a row.\r\ntwo.txt,$20,Complete",
    );
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});

test("Stop cancels the active row and leaves the row pending", async () => {
  const { root, container } = setupRoot();
  let cancelCount = 0;
  let rejectRow: ((reason: Error) => void) | undefined;
  const calls: string[] = [];
  const services = {
    fileService: {
      async searchWorkspaceFiles() {
        return files;
      },
    },
    modelSelectionService: {
      onDidChange: Event.None,
      async getView() {
        return serviceView();
      },
    },
    documentComparisonService: {
      async getAvailability() {
        return { available: true as const };
      },
      async extractRow(params: { filePath: string }) {
        calls.push(params.filePath);
        return new Promise<{ filePath: string; values: string[]; truncated: boolean }>(
          (_, reject) => {
            rejectRow = reject;
          },
        );
      },
      async cancel() {
        cancelCount += 1;
        rejectRow?.(new DOMException("cancelled", "AbortError"));
      },
      async suggestColumns() {
        return ["Price"];
      },
      async saveTable() {
        return { path: "/private/table.md", title: "Document comparison" };
      },
    },
  } as unknown as IServiceAccessor;
  const platform = {
    async saveFile() {
      return { success: true, path: "/tmp/out.csv" };
    },
  } as unknown as IPlatformService;
  useRemoteWorkspaceSessionStore.setState({
    baseServices: null,
    sessionsById: {},
    sessionIdByWorkspacePath: {},
    sessionIdByWorkspaceIdentity: {},
  });
  try {
    await act(async () => mount(root, services, platform));
    await flush(180);
    await act(async () =>
      testDom.window.document
        .querySelector<HTMLButtonElement>('button[aria-label="Select one.txt"]')!
        .click(),
    );
    await act(async () =>
      testDom.window.document
        .querySelector<HTMLButtonElement>('button[aria-label="Select two.txt"]')!
        .click(),
    );
    await act(async () =>
      setTextValue(
        testDom.window.document.querySelector<HTMLTextAreaElement>("#document-comparison-columns")!,
        "Price",
      ),
    );
    const compare = [...testDom.window.document.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Compare",
    )!;
    await act(async () => compare.click());
    await flush();
    const stop = [...testDom.window.document.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Stop",
    )!;
    await act(async () => stop.click());
    await flush();
    assert.equal(cancelCount, 1);
    assert.deepEqual(calls, ["one.txt"]);
    const table = testDom.window.document.querySelector("table");
    assert.match(table?.textContent ?? "", /one\.txt/u);
    assert.match(table?.textContent ?? "", /Pending/u);
    assert.doesNotMatch(table?.textContent ?? "", /cancelled|AbortError/iu);
    assert.match(table?.textContent ?? "", /two\.txt/u);
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});

test("an older remote Host without the comparison channel is reported as unavailable", async () => {
  const { root, container } = setupRoot();
  const services = {
    fileService: {
      async searchWorkspaceFiles() {
        return files;
      },
    },
    modelSelectionService: {
      onDidChange: Event.None,
      async getView() {
        return serviceView();
      },
    },
    documentComparisonService: {
      async getAvailability() {
        throw new Error("Unknown channel: documentComparisons");
      },
    },
  } as unknown as IServiceAccessor;
  const platform = {} as IPlatformService;
  useRemoteWorkspaceSessionStore.setState({
    baseServices: null,
    sessionsById: {},
    sessionIdByWorkspacePath: {},
    sessionIdByWorkspaceIdentity: {},
  });
  try {
    await act(async () => mount(root, services, platform));
    await flush();
    assert.match(
      testDom.window.document.querySelector('[data-testid="document-comparison-dialog"]')
        ?.textContent ?? "",
      /This Host cannot compare documents\./u,
    );
    const compare = [...testDom.window.document.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Compare",
    );
    assert.ok(compare?.disabled);
  } finally {
    await act(async () => root.unmount());
    container.replaceChildren();
  }
});
