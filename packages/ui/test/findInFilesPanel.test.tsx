// specs/find-in-files.md: the real Find in files panel over the Host's real file service on a
// temporary folder: results tree, replacement preview, Replace all, Undo replace, a file left out,
// and a confirmation that counts matches the list does not show.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/findInFilesPanel.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createFileService } from "../../services/src/file/fileService.ts";
import { FindInFilesPanel } from "../src/find-in-files/FindInFilesPanel.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

test("find, preview, replace in the checked files, and undo", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-find-ui-"));
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "a.ts"), "const oldName = 1;\nexport { oldName };\n");
  await writeFile(join(root, "src", "b.ts"), "import { oldName } from './a';\n");
  await writeFile(join(root, "notes.md"), "oldName is documented here.\n");
  // 250 matches on one line: 200 are listed, Replace all changes all 250.
  await writeFile(join(root, "many.txt"), `${"hit ".repeat(250)}\n`);
  const service = createFileService();
  const opened: Array<[string, number]> = [];
  const confirmations: string[] = [];
  const container = testDom.window.document.getElementById("root")!;
  const reactRoot = createRoot(container);
  await act(async () =>
    reactRoot.render(
      <OrvletIntlProvider>
        <FindInFilesPanel
          fileService={service}
          workspaceRoot={root}
          onOpenFile={(path, line) => void opened.push([path, line])}
          confirm={async (options) => {
            confirmations.push(`${options.title} ${options.description}`);
            return true;
          }}
        />
      </OrvletIntlProvider>,
    ),
  );
  const doc = testDom.window.document;
  const q = <T extends HTMLElement = HTMLElement>(selector: string) => doc.querySelector<T>(selector);
  const type = async (testId: string, value: string) => {
    const input = q<HTMLInputElement>(`[data-testid="${testId}"]`)!;
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
  };
  const waitFor = async (predicate: () => boolean, what: string) => {
    // Wall-clock bound (15 s), not an iteration count, so loaded machines get the same budget.
    const deadline = Date.now() + 15_000;
    while (!predicate() && Date.now() < deadline) {
      await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
    }
    assert.ok(predicate(), what);
  };
  try {
    await type("find-in-files-query", "oldName");
    await act(async () => q('[data-testid="find-in-files-search"]')!.click());
    await waitFor(() => Boolean(q('[data-testid="find-in-files-summary"]')), "results");
    assert.match(q('[data-testid="find-in-files-summary"]')!.textContent ?? "", /^4 matches in 3 files/u);
    const files = [...doc.querySelectorAll<HTMLElement>("[data-find-file]")].map((node) => node.dataset.findFile);
    assert.deepEqual(files, ["notes.md", "src/a.ts", "src/b.ts"]);

    // Clicking a match opens the file at its line.
    await act(async () => q('[data-find-match="src/a.ts:2"]')!.click());
    assert.deepEqual(opened, [[join(root, "src", "a.ts"), 2]]);

    // The preview shows the replaced text next to each match.
    await type("find-in-files-replacement", "newName");
    assert.equal(doc.querySelectorAll("[data-find-preview]").length, 4);
    assert.equal(q("[data-find-preview]")!.textContent, "newName");

    // Leave notes.md out: its match shows no replacement preview, then replace in the other two files.
    await act(async () => q<HTMLInputElement>('[data-find-include="notes.md"]')!.click());
    assert.equal(q('[data-find-file="notes.md"] [data-find-preview]'), null, "an unticked file shows no preview");
    assert.equal(doc.querySelectorAll("[data-find-preview]").length, 3);
    await act(async () => q('[data-testid="find-in-files-replace-all"]')!.click());
    await waitFor(() => /Replaced/u.test(q('[data-testid="find-in-files-message"]')?.textContent ?? ""), "the replace");
    assert.equal(confirmations.length, 1);
    assert.match(confirmations[0]!, /^Replace 3 matches in 2 files\? Each file is written/u);
    assert.match(q('[data-testid="find-in-files-message"]')!.textContent ?? "", /Replaced 3 in 2 files\./u);
    assert.equal(await readFile(join(root, "src", "a.ts"), "utf8"), "const newName = 1;\nexport { newName };\n");
    assert.equal(await readFile(join(root, "notes.md"), "utf8"), "oldName is documented here.\n");

    await act(async () => q('[data-testid="find-in-files-undo"]')!.click());
    await waitFor(() => /Restored/u.test(q('[data-testid="find-in-files-message"]')?.textContent ?? ""), "the undo");
    assert.match(q('[data-testid="find-in-files-message"]')!.textContent ?? "", /Restored 2 files\./u);
    assert.equal(await readFile(join(root, "src", "a.ts"), "utf8"), "const oldName = 1;\nexport { oldName };\n");
    assert.equal(await readFile(join(root, "src", "b.ts"), "utf8"), "import { oldName } from './a';\n");

    // A file with more matches than listed: the count and the confirmation say all of them.
    await type("find-in-files-query", "hit");
    await act(async () => q('[data-testid="find-in-files-search"]')!.click());
    await waitFor(() => /250 matches in 1 file, 200 listed/u.test(q('[data-testid="find-in-files-summary"]')?.textContent ?? ""), "the unlisted count");
    assert.equal(q('[data-find-count="many.txt"]')!.textContent, "250");
    await type("find-in-files-replacement", "HIT");
    await act(async () => q('[data-testid="find-in-files-replace-all"]')!.click());
    await waitFor(() => /Replaced 250 in 1 file\./u.test(q('[data-testid="find-in-files-message"]')?.textContent ?? ""), "all 250 replaced");
    assert.match(confirmations[1]!, /^Replace 250 matches in 1 file\? This includes matches that are not listed\./u);
    assert.equal(await readFile(join(root, "many.txt"), "utf8"), `${"HIT ".repeat(250)}\n`);

    // An invalid expression is reported and searches nothing.
    await act(async () => q('[data-testid="find-in-files-regex"]')!.click());
    await type("find-in-files-query", "(");
    await act(async () => q('[data-testid="find-in-files-search"]')!.click());
    await waitFor(() => Boolean(q('[role="alert"]')), "the regex error");
  } finally {
    await act(async () => reactRoot.unmount());
    service.disposeAll();
    await rm(root, { recursive: true, force: true });
  }
});
