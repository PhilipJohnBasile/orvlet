// A2UI tool-card primitives (specs/a2ui-surfaces.md, "Tool-card primitives", row 1950): accordion,
// carousel, tag, callout, data/project image and an editable table bound to a list of records.
// Run with: cd packages/ui && pnpm exec tsx --test test/a2uiToolCardSurface.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { A2UI_BASIC_CATALOG_ID } from "@orvlet/shared/a2ui";
import { createFileService } from "../../services/src/file/fileService.js";
import { A2uiSurfaceBlock } from "../src/a2ui/A2uiSurfaceBlock.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");
const settle = async () => {
  for (let index = 0; index < 10; index += 1) await act(async () => await new Promise((resolve) => setTimeout(resolve, 5)));
};
const shown = (container: HTMLElement) => container.querySelector("[data-a2ui-surface]")!.textContent!;
const DATA_PNG = `data:image/png;base64,${PNG.toString("base64")}`;

function surface(components: unknown[], dataModel: unknown = {}) {
  return [
    { version: "v0.9", createSurface: { surfaceId: "s", catalogId: A2UI_BASIC_CATALOG_ID } },
    { version: "v0.9", updateComponents: { surfaceId: "s", components } },
    { version: "v0.9", updateDataModel: { surfaceId: "s", value: dataModel } },
  ];
}

const button = (container: HTMLElement, text: string) => {
  const found = [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === text);
  assert.ok(found, `button ${text}`);
  return found as HTMLButtonElement;
};
const key = (element: Element, name: string) => element.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));

function setControlValue(element: Element, value: string) {
  const prototype = testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

async function mount(source: unknown[], options: { services?: IServiceAccessor; workspace?: string; stateKey?: string } = {}) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const tree = (stateKey: string) => {
    const block = (
      <InteractiveAnswerStateProvider scopeKey="owner">
        <A2uiSurfaceBlock
          source={JSON.stringify(source)}
          sourceLabel="Tool card"
          stateKey={stateKey}
          scope={options.workspace ? { workspaceKey: options.workspace, sessionId: "t", responseKey: "r", workspacePath: options.workspace } : null}
        />
      </InteractiveAnswerStateProvider>
    );
    return options.services ? <ServiceProvider services={options.services}>{block}</ServiceProvider> : block;
  };
  await act(async () => root.render(tree(options.stateKey ?? "k")));
  await settle();
  return { container, root, render: (stateKey: string) => act(async () => root.render(tree(stateKey))) };
}

test("accordion toggles, moves focus with arrow keys, and carousel steps with buttons and ArrowRight", async () => {
  const { container, root } = await mount(
    surface([
      { id: "root", component: "Column", children: ["acc", "car"] },
      { id: "acc", component: "Accordion", items: [{ title: "First", child: "t1" }, { title: "Second", child: "t2" }] },
      { id: "t1", component: "Text", text: "first body" },
      { id: "t2", component: "Text", text: "second body" },
      { id: "car", component: "Carousel", slides: [{ child: "s1" }, { child: "s2" }, { child: "s3" }] },
      { id: "s1", component: "Text", text: "slide one" },
      { id: "s2", component: "Text", text: "slide two" },
      { id: "s3", component: "Text", text: "slide three" },
    ]),
  );
  try {
    assert.doesNotMatch(shown(container), /first body/u);
    await act(async () => button(container, "First").click());
    assert.match(shown(container), /first body/u);
    assert.equal(button(container, "First").getAttribute("aria-expanded"), "true");
    await act(async () => button(container, "Second").click());
    assert.match(shown(container), /second body/u);
    assert.equal(button(container, "First").getAttribute("aria-expanded"), "false", "single mode closes the other section");
    button(container, "First").focus();
    await act(async () => key(button(container, "First"), "ArrowDown"));
    assert.equal(testDom.window.document.activeElement, button(container, "Second"), "arrow keys move between headers");

    const carousel = container.querySelector('[aria-roledescription="carousel"]') as HTMLElement;
    assert.equal(carousel.tabIndex, 0);
    assert.match(carousel.textContent!, /slide one.*Slide 1 of 3/su);
    assert.equal(button(container, "Previous").disabled, true);
    await act(async () => button(container, "Next").click());
    assert.match(carousel.textContent!, /slide two.*Slide 2 of 3/su);
    carousel.focus();
    await act(async () => key(carousel, "ArrowRight"));
    assert.match(carousel.textContent!, /slide three.*Slide 3 of 3/su);
    assert.equal(button(container, "Next").disabled, true);
    await act(async () => key(carousel, "ArrowLeft"));
    assert.match(carousel.textContent!, /slide two/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("tag and callout render their tones with existing components; multiple accordion keeps several open", async () => {
  const { container, root } = await mount(
    surface([
      { id: "root", component: "Column", children: ["tag", "badge", "note", "multi"] },
      { id: "tag", component: "Tag", text: "Beta", tone: "warning" },
      { id: "badge", component: "Badge", text: { path: "/label" } },
      { id: "note", component: "Callout", title: "Careful", text: "This changes files.", tone: "danger" },
      { id: "multi", component: "Accordion", multiple: true, items: [{ title: "A", child: "ta" }, { title: "B", child: "tb" }] },
      { id: "ta", component: "Text", text: "body a" },
      { id: "tb", component: "Text", text: "body b" },
    ], { label: "From model" }),
  );
  try {
    const tag = container.querySelector('[data-slot="badge"][data-a2ui-tone="warning"]');
    assert.ok(tag);
    assert.equal(tag.textContent, "Beta");
    assert.equal(container.querySelector('[data-a2ui-id="badge"]')!.textContent, "From model");
    const note = container.querySelector('[role="note"]')!;
    assert.equal(note.getAttribute("data-a2ui-tone"), "danger");
    assert.match(note.textContent!, /Careful.*This changes files\./su);
    await act(async () => button(container, "A").click());
    await act(async () => button(container, "B").click());
    assert.match(shown(container), /body a.*body b/su);
  } finally {
    await act(async () => root.unmount());
  }
});

test("the table edits write to <list>/<row>/<key>, survive a remount and reset, and send nothing", async () => {
  const fetches: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (...args: unknown[]) => (fetches.push(args), new Response("{}"))) as typeof fetch;
  const source = surface(
    [
      { id: "root", component: "Column", children: ["grid", "echo"] },
      { id: "grid", component: "DataTable", rows: { path: "/items" }, columns: [{ key: "name", title: "Item" }, { key: "qty", title: "Qty", editable: true }, { key: "ok", title: "Done", editable: true }, { key: "note", editable: true }] },
      { id: "echo", component: "Text", text: { call: "formatString", args: { value: "second=${/items/1/qty} done=${/items/1/ok}" } } },
    ],
    { items: [{ name: "Tea", qty: 1, ok: false, note: "hot" }, { name: "Cake", qty: 2, ok: false, note: "" }] },
  );
  const { container, root, render } = await mount(source);
  try {
    const qty = container.querySelectorAll('input[aria-label="Qty, row 2"]')[0]!;
    assert.equal((qty as HTMLInputElement).type, "number");
    await act(async () => setControlValue(qty, "7"));
    assert.match(shown(container), /second=7/u);
    await act(async () => setControlValue(container.querySelector('input[aria-label="note, row 1"]')!, "iced"));
    assert.equal((container.querySelector('input[aria-label="note, row 1"]') as HTMLInputElement).value, "iced");
    await act(async () => (container.querySelector('[aria-label="Done, row 2"]') as HTMLElement).click());
    assert.match(shown(container), /done=true/u);
    assert.equal(container.querySelector('input[aria-label="Item, row 1"]'), null, "non-editable columns are text");
    await act(async () => setControlValue(qty, ""));
    assert.match(shown(container), /second=7/u, "an unparsable number keeps the previous value");

    await render("k");
    assert.match(shown(container), /second=7/u, "edits survive a remount");
    await act(async () => button(container, "Reset values").click());
    assert.match(shown(container), /second=2 done=false/u);
    assert.equal(fetches.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
  }
});

test("misuse draws only a placeholder naming the field path", async () => {
  const { container, root } = await mount(
    surface(
      [
        { id: "root", component: "Column", children: ["grid", "acc", "pic", "tag", "rows"] },
        { id: "grid", component: "DataTable", rows: [{ name: "x" }], columns: [{ key: "name" }] },
        { id: "acc", component: "Accordion", items: [{ title: "One", child: "tag" }, { title: "Two" }] },
        { id: "pic", component: "ToolImage", url: "https://example.com/a.png", description: "remote" },
        { id: "tag", component: "Tag", text: "ok", tone: "loud" },
        { id: "rows", component: "DataTable", rows: { path: "/bad" }, columns: [{ key: "a" }] },
      ],
      { bad: [1, 2] },
    ),
  );
  try {
    const refusals = [...container.querySelectorAll("[data-a2ui-refusal]")].map((node) => node.textContent);
    assert.deepEqual(refusals, [
      "DataTable refused: components.grid.rows: must be a {path} binding to a list of records",
      "Accordion refused: components.acc.items.1.child: needs a component id",
      "ToolImage refused: components.pic.url: remote images are not loaded here; use a data: image or a project file",
      "Tag refused: components.tag.tone: must be one of neutral, info, success, warning, danger",
      "DataTable refused: components.rows.rows/0: is not a record",
    ]);
    assert.equal(container.querySelectorAll("table, img").length, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

test("ToolImage draws data: and project images (read confined to the project) and refuses an escaping file", async (t) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-a2ui-toolimage-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "workspace");
  await mkdir(join(workspace, "assets"), { recursive: true });
  await writeFile(join(workspace, "assets", "dot.png"), PNG);
  await writeFile(join(base, "secret.png"), PNG);
  await symlink(join(base, "secret.png"), join(workspace, "assets", "escape.png"));
  const real = createFileService();
  t.after(() => real.disposeAll());
  const calls: Array<{ path: string; withinRoot?: string }> = [];
  const services = { fileService: { readMediaPreview: (p: { path: string; withinRoot?: string }) => (calls.push(p), real.readMediaPreview(p)) } } as unknown as IServiceAccessor;
  const originalFetch = globalThis.fetch;
  const fetches: unknown[] = [];
  globalThis.fetch = (async (...args: unknown[]) => (fetches.push(args), new Response("{}"))) as typeof fetch;
  const { container, root } = await mount(
    surface([
      { id: "root", component: "Column", children: ["d", "p", "e"] },
      { id: "d", component: "ToolImage", url: DATA_PNG, description: "Embedded" },
      { id: "p", component: "ToolImage", url: "assets/dot.png", description: "Project" },
      { id: "e", component: "ToolImage", url: "assets/escape.png", description: "Escape" },
    ]),
    { services, workspace },
  );
  try {
    const images = [...container.querySelectorAll("img")];
    assert.equal(images.length, 2);
    assert.equal(images[0]!.getAttribute("src"), DATA_PNG);
    assert.equal(images[0]!.getAttribute("alt"), "Embedded");
    assert.match(images[1]!.getAttribute("src")!, /^data:image\/png;base64,/u);
    assert.equal(images[1]!.getAttribute("alt"), "Project");
    assert.ok(calls.length === 2 && calls.every((call) => call.withinRoot === workspace));
    assert.match(shown(container), /This file is not in the project, is too large or cannot be read\./u);
    assert.equal(fetches.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
  }
});
