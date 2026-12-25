// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 2031 (specs/mockup-preview.md): the chat card in a real React tree with a fake file service: it shows the
// current content of both files, picks up an edit, keeps the last content under "Couldn't refresh" when a read
// fails, and sends a comment anchored on a source line to the task.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { StoreProvider } from "../src/store/StoreProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { MockupPreviewCard } from "../src/mockups/MockupPreviewCard.js";
import { MOCKUP_REFRESH_MS } from "../src/mockups/useMockupFile.js";

const broadcastService = new Proxy({}, { get: () => () => () => {} }) as never;
// No desktop artifact platform here: the widget falls back to showing the mockup's source, which carries the file text.
const platform = new Proxy({}, { get: (_t, name) => (name === "then" || name === "artifacts" ? undefined : () => undefined) }) as never;
const WORKSPACE = "/projects/mock";
const BEFORE = ".orvlet/mockups/before.html";
const AFTER = ".orvlet/mockups/after.html";
const wait = (ms: number) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));
const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;

interface FakeFiles {
  contents: Record<string, string | Error>;
  reads: string[];
}

function services(files: FakeFiles): IServiceAccessor {
  const fileService = {
    readTextFile: async ({ path }: { path: string }) => {
      files.reads.push(path);
      const value = files.contents[path.slice(WORKSPACE.length + 1)];
      if (value === undefined) throw new Error("No such file");
      if (value instanceof Error) throw value;
      return { path, content: value, offset: 0, bytesRead: value.length, totalBytes: value.length, truncated: false, isBinary: false };
    },
  };
  const known: Record<string, unknown> = { fileService, orvletAgentService: {} };
  return new Proxy(known, { get: (target, name) => (typeof name === "string" ? target[name] : undefined) }) as unknown as IServiceAccessor;
}

async function mount(files: FakeFiles, sendComment: React.ComponentProps<typeof MockupPreviewCard>["sendComment"]) {
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const scope = { workspaceKey: WORKSPACE, taskId: "task-mock", responseKey: "row-1", workspacePath: WORKSPACE };
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <StoreProvider broadcastService={broadcastService}>
            <TabStoreProvider>
              <ServiceProvider services={services(files)}>
                <MockupPreviewCard input={{ title: "New header", before: BEFORE, after: AFTER }} scope={scope} workspacePath={WORKSPACE} sendComment={sendComment} />
              </ServiceProvider>
            </TabStoreProvider>
          </StoreProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  await wait(60);
  return { root, container: testDom.window.document.getElementById("root")! };
}

const sideText = (container: Element, side: string) => container.querySelector(`[data-testid="mockup-side"][data-side="${side}"]`)?.textContent ?? "";

test("row 2031: both files show their current content, an edit appears on the next refresh and a failed read keeps the last content", async () => {
  const files: FakeFiles = { contents: { [BEFORE]: "<p>old header</p>", [AFTER]: "<p>new header v1</p>" }, reads: [] };
  const { root, container } = await mount(files, async () => true);
  try {
    assert.equal(container.querySelector('[data-testid="mockup-title"]')?.textContent, "New header");
    assert.deepEqual([...container.querySelectorAll('[data-testid="mockup-side"]')].map((node) => node.getAttribute("data-side")), ["deletions", "additions"]);
    assert.match(sideText(container, "deletions"), /Before.*before\.html.*old header/su);
    assert.match(sideText(container, "additions"), /After.*after\.html.*new header v1/su);
    assert.deepEqual(files.reads.sort(), [`${WORKSPACE}/${AFTER}`, `${WORKSPACE}/${BEFORE}`].sort(), "each file is read once on mount");

    // The agent edits the proposal in place: the same card shows the new content.
    files.contents[AFTER] = "<p>new header v2</p>";
    await wait(MOCKUP_REFRESH_MS + 400);
    assert.match(sideText(container, "additions"), /new header v2/u);
    assert.doesNotMatch(sideText(container, "additions"), /new header v1/u);
    assert.match(sideText(container, "deletions"), /old header/u, "the other side is unchanged");
    assert.equal(container.querySelector('[data-testid="mockup-refresh-error"]'), null);

    // The file is deleted under the mounted card: it keeps its last version under a notice.
    files.contents[AFTER] = new Error("No such file");
    await wait(MOCKUP_REFRESH_MS + 400);
    assert.match(sideText(container, "additions"), /new header v2/u, "the last loaded version stays");
    assert.match(container.querySelector('[data-testid="mockup-refresh-error"]')?.textContent ?? "", /Couldn't refresh: showing the last loaded version\. No such file/u);
    // It reads again when the file comes back.
    files.contents[AFTER] = "<p>new header v3</p>";
    await wait(MOCKUP_REFRESH_MS + 400);
    assert.match(sideText(container, "additions"), /new header v3/u);
    assert.equal(container.querySelector('[data-testid="mockup-refresh-error"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("row 2031: a comment on a source line goes to the task like a diff comment, anchored on the right side and line", async () => {
  const files: FakeFiles = { contents: { [BEFORE]: "<h1>Old</h1>\n<p>keep</p>\n", [AFTER]: "<h1>New</h1>\n<p>keep</p>\n<nav>added</nav>\n" }, reads: [] };
  const sent: Array<{ taskId: string; path: string; comment: { range: { side: string; start: number; end: number }; code: string; comment: string } }> = [];
  const { root, container } = await mount(files, async (input) => (sent.push({ taskId: input.taskId, path: input.path, comment: input.comment }), true));
  try {
    assert.equal(container.querySelector('[data-testid="mockup-source"]'), null, "source is hidden until asked for");
    await act(async () => container.querySelector<HTMLElement>('[data-testid="mockup-source-toggle"]')!.click());
    const sources = [...container.querySelectorAll<HTMLElement>('[data-testid="mockup-source"]')];
    assert.deepEqual(sources.map((node) => node.getAttribute("data-path")), [BEFORE, AFTER]);
    assert.equal(sources[1]!.querySelectorAll('[data-testid="mockup-source-line"]').length, 3);

    const lineThree = sources[1]!.querySelector<HTMLElement>('[data-testid="mockup-source-line"][data-line="3"]')!;
    await act(async () => lineThree.querySelector<HTMLElement>('[data-testid="mockup-comment-open"]')!.click());
    const input = lineThree.querySelector<HTMLInputElement>('[data-testid="mockup-comment-input"]')!;
    await act(async () => {
      setter.call(input, "Make the nav sticky");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => lineThree.querySelector<HTMLElement>('[data-testid="mockup-comment-send"]')!.click());
    await wait(30);
    assert.deepEqual(sent, [{ taskId: "task-mock", path: AFTER, comment: { range: { side: "additions", start: 3, end: 3 }, code: "<nav>added</nav>", comment: "Make the nav sticky" } }]);
    assert.equal(lineThree.querySelector('[data-testid="mockup-comment-input"]'), null, "the field closes after an accepted send");

    // A comment on the before file anchors on the removed side.
    const beforeLine = sources[0]!.querySelector<HTMLElement>('[data-testid="mockup-source-line"][data-line="1"]')!;
    await act(async () => beforeLine.querySelector<HTMLElement>('[data-testid="mockup-comment-open"]')!.click());
    const second = beforeLine.querySelector<HTMLInputElement>('[data-testid="mockup-comment-input"]')!;
    await act(async () => {
      setter.call(second, "Keep this heading");
      second.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => beforeLine.querySelector<HTMLElement>('[data-testid="mockup-comment-send"]')!.click());
    await wait(30);
    assert.equal(sent[1]?.path, BEFORE);
    assert.equal(sent[1]?.comment.range.side, "deletions");
  } finally {
    await act(async () => root.unmount());
  }
});
