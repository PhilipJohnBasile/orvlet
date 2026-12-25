// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/keepViewsPickerComponents.test.tsx
// The components of rows 1805, 1867, 1789 and 1792 rendered in jsdom: the copy picker writes the chosen
// part (plain, Markdown, rich), the Views menu copies an open-artifact link, the Rendered/Source toggle
// switches, and the TeX pane keeps the last PDF visible beside the failure.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { CopyPickerDialog } from "../src/v4/CopyPickerDialog.js";
import { ArtifactSourceToggle, ArtifactViewsMenu } from "../src/artifacts/ArtifactViewsMenu.js";
import { TexPdfPane } from "../src/file-editor/TexPdfPane.js";
import { INITIAL_TEX_PREVIEW, reduceTexPreview } from "../src/file-editor/texPreviewState.js";

const doc = testDom.window.document;
const q = (id: string) => doc.querySelector<HTMLElement>(`[data-testid="${id}"]`);

async function mount(node: React.ReactNode) {
  const root = createRoot(doc.getElementById("root")!);
  await act(async () => root.render(<OrvletIntlProvider>{node}</OrvletIntlProvider>));
  return { unmount: () => act(async () => root.unmount()) };
}

const REPLY = "Intro.\n\n> A quote.\n\n```ts\nconst a = 1;\n```\n\nOutro **bold**.";

test("the copy picker lists the reply, code block and quote and copies each as plain, Markdown or rich text", async () => {
  const written: Array<{ kind: "text"; text: string } | { kind: "rich"; types: string[] }> = [];
  const nav = globalThis.navigator as unknown as { clipboard?: unknown };
  Object.defineProperty(nav, "clipboard", {
    configurable: true,
    value: {
      writeText: async (text: string) => void written.push({ kind: "text", text }),
      write: async (items: Array<{ types: string[] }>) => void written.push({ kind: "rich", types: items[0]!.types }),
    },
  });
  (globalThis as unknown as { ClipboardItem: unknown }).ClipboardItem = class {
    readonly types: string[];
    constructor(items: Record<string, unknown>) {
      this.types = Object.keys(items);
    }
  };
  let open = true;
  const view = await mount(<CopyPickerDialog text={REPLY} open onOpenChange={(next) => (open = next)} />);
  try {
    const ids = [...doc.querySelectorAll<HTMLElement>('[data-testid^="copy-picker-part-"]')].map((node) => node.dataset.testid);
    assert.deepEqual(ids, ["copy-picker-part-reply", "copy-picker-part-quote-1", "copy-picker-part-code-1"]);
    await act(async () => q("copy-picker-part-code-1")!.click());
    await act(async () => q("copy-picker-plain")!.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    assert.deepEqual(written.at(-1), { kind: "text", text: "const a = 1;" });
    assert.equal(open, false, "the picker closes after a copy");
    await act(async () => q("copy-picker-part-reply")!.click());
    await act(async () => q("copy-picker-rich")!.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    assert.deepEqual(written.at(-1), { kind: "rich", types: ["text/html", "text/plain"] });
  } finally {
    await view.unmount();
  }
});

test("the Views menu lists views, selects one and copies the link to it", async () => {
  const copied: string[] = [];
  const platform = { writeClipboardText: async (text: string) => void copied.push(text) } as unknown as IPlatformService;
  const selected: string[] = [];
  const view = await mount(
    <PlatformProvider platform={platform}>
      <ArtifactViewsMenu
        views={[{ anchor: "overview", label: "Overview" }, { anchor: "costs", label: "Costs" }]}
        activeAnchor="overview"
        onSelect={(anchor) => selected.push(anchor)}
        link={{ taskId: "t1", workspace: "/repo", artifactId: "art1" }}
      />
    </PlatformProvider>,
  );
  try {
    assert.match(q("artifact-views")!.textContent ?? "", /Views \(2\)/);
    await act(async () => q("artifact-view-costs")!.click());
    assert.deepEqual(selected, ["costs"]);
    await act(async () => q("artifact-view-copy-costs")!.click());
    assert.deepEqual(copied, ["orvlet://shortcuts/open-artifact?task=t1&workspace=%2Frepo&artifact=art1#costs"]);
  } finally {
    await view.unmount();
  }
});

test("the Rendered / Source toggle switches the HTML view", async () => {
  const seen: boolean[] = [];
  const view = await mount(<ArtifactSourceToggle showingSource={false} onChange={(value) => seen.push(value)} />);
  try {
    assert.equal(q("artifact-view-rendered")!.getAttribute("aria-pressed"), "true");
    await act(async () => q("artifact-view-source")!.click());
    await act(async () => q("artifact-view-rendered")!.click());
    assert.deepEqual(seen, [true, false]);
  } finally {
    await view.unmount();
  }
});

test("the TeX pane shows the failure and diagnostics and offers Recompile", async () => {
  let state = reduceTexPreview(INITIAL_TEX_PREVIEW, {
    type: "result",
    text: "v1",
    result: { status: "failed", engine: "pdflatex", diagnostics: [{ severity: "error", message: "Undefined control sequence.", line: 4 }], logTail: "", durationMs: 5 },
  });
  let recompiles = 0;
  const view = await mount(<TexPdfPane state={state} onRecompile={() => (recompiles += 1)} fileName="paper.tex" />);
  try {
    assert.equal(q("tex-preview-status")!.dataset.status, "failed");
    assert.match(q("tex-preview-diagnostics")!.textContent ?? "", /Line 4: Undefined control sequence\./);
    assert.match(q("tex-preview-pdf")!.textContent ?? "", /appears here after the first successful compile/);
    await act(async () => q("tex-preview-recompile")!.click());
    assert.equal(recompiles, 1);
  } finally {
    await view.unmount();
  }
  state = reduceTexPreview(INITIAL_TEX_PREVIEW, { type: "result", text: "", result: { status: "no-engine", message: "No TeX engine was found. Install MacTeX or BasicTeX." } });
  const second = await mount(<TexPdfPane state={state} onRecompile={() => undefined} fileName="paper.tex" />);
  try {
    assert.match(q("tex-preview-message")!.textContent ?? "", /Install MacTeX or BasicTeX/);
    assert.equal(q("tex-preview-status")!.textContent?.includes("No TeX engine installed"), true);
  } finally {
    await second.unmount();
  }
});
