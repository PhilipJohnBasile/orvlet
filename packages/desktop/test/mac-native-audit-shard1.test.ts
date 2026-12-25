// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure-CPU unit tests for Wave 1 Shard 1 (MAC-04, MAC-06, MAC-09, MAC-10):
// - MAC-04: macOS local document proxy (`desktopRepresentedFilename.ts`)
// - MAC-06: determinate Dock download progress (`desktopEngineMenu.ts` + `desktopDockProgress.ts`)
// - MAC-09: contextual native Print dialog (`desktopPrintDocument.ts`)
// - MAC-10: native macOS Edit roles & text context menu (`desktopNativeMenuTemplates.ts` + `desktopWindowChrome.ts`)
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import type { MenuItemConstructorOptions } from "electron";
import { getDesktopMenuMessage, type DesktopMenuMessageId } from "../../shared/src/index.ts";
import {
  createRepresentedFilenameController,
  isLexicallyValidLocalRepresentedPath,
  type RepresentedFilenameWindow,
} from "../src/main/desktopRepresentedFilename.ts";
import { orvletEngineDockProgress } from "../src/main/desktopEngineMenu.ts";
import {
  createDockProgressBarProjector,
  type ProgressBarWindow,
} from "../src/main/desktopDockProgress.ts";
import {
  MAX_PRINT_DOCUMENT_HTML_BYTES,
  PRINT_DOCUMENT_CSP,
  createDesktopPrintDocumentHandler,
  normalizePrintCallbackOutcome,
  prepareCspSafePrintHtml,
  type HiddenPrintWindow,
  type PrintableWebContents,
} from "../src/main/desktopPrintDocumentCore.ts";
import {
  buildEditMenuSubmenu,
  buildTextContextMenuTemplate,
  type TextContextMenuActions,
  type TextContextMenuParams,
} from "../src/main/desktopNativeMenuTemplates.ts";

const scratch = await mkdtemp(join(tmpdir(), "orvlet-mac-shard1-"));
after(() => rm(scratch, { recursive: true, force: true }));

function fakeRepresentedWindow(id: number): RepresentedFilenameWindow & {
  calls: string[];
  destroyed: boolean;
} {
  const win = {
    id,
    destroyed: false,
    calls: [] as string[],
    isDestroyed() {
      return this.destroyed;
    },
    setRepresentedFilename(filename: string) {
      this.calls.push(filename);
    },
  };
  return win;
}

test("MAC-04: representedFilename validates existing files/directories asynchronously, clears invalid/null, and drops stale races", async () => {
  const projectDir = join(scratch, "project-root");
  await mkdir(projectDir, { recursive: true });
  const localFile = join(projectDir, "README.md");
  await writeFile(localFile, "# Hello\n", "utf8");
  const symlinkFile = join(projectDir, "link.md");
  await symlink(localFile, symlinkFile);

  assert.equal(isLexicallyValidLocalRepresentedPath("/tmp/a"), true);
  assert.equal(isLexicallyValidLocalRepresentedPath("relative/a.ts"), false);
  assert.equal(isLexicallyValidLocalRepresentedPath("/tmp/bad\0path"), false);
  assert.equal(isLexicallyValidLocalRepresentedPath(""), false);
  assert.equal(isLexicallyValidLocalRepresentedPath(null), false);

  const win = fakeRepresentedWindow(1);
  const controller = createRepresentedFilenameController({ platform: "darwin" });

  // Existing local file resolves canonical path.
  const resolvedFile = await controller.setForWindow(win, localFile);
  assert.ok(resolvedFile?.endsWith("/README.md"));
  assert.equal(win.calls.at(-1), resolvedFile);

  // Symlink resolves to canonical target realpath.
  const resolvedLink = await controller.setForWindow(win, symlinkFile);
  assert.equal(resolvedLink, resolvedFile);
  assert.equal(win.calls.at(-1), resolvedFile);

  // Existing local directory (project root) is accepted.
  const resolvedDir = await controller.setForWindow(win, projectDir);
  assert.ok(resolvedDir?.endsWith("/project-root"));
  assert.equal(win.calls.at(-1), resolvedDir);

  // Null clears immediately.
  assert.equal(await controller.setForWindow(win, null), null);
  assert.equal(win.calls.at(-1), "");

  // Missing path, relative path, NUL byte clear to "".
  await controller.setForWindow(win, join(projectDir, "does-not-exist.ts"));
  assert.equal(win.calls.at(-1), "");
  await controller.setForWindow(win, "relative/file.ts");
  assert.equal(win.calls.at(-1), "");
  await controller.setForWindow(win, `${localFile}\0`);
  assert.equal(win.calls.at(-1), "");

  // Non-darwin is a no-op.
  const linuxWin = fakeRepresentedWindow(2);
  const linuxController = createRepresentedFilenameController({ platform: "linux" });
  await linuxController.setForWindow(linuxWin, localFile);
  assert.deepEqual(linuxWin.calls, []);

  // Stale async race protection: slow first lookup must NOT overwrite later clear or newer file.
  let releaseSlowStat!: () => void;
  const slowStatGate = new Promise<void>((res) => {
    releaseSlowStat = res;
  });
  const raceWin = fakeRepresentedWindow(3);
  const raceController = createRepresentedFilenameController({
    platform: "darwin",
    statPath: async (target) => {
      if (target === "/slow/file.ts") await slowStatGate;
      return { isFile: () => true, isDirectory: () => false };
    },
    realpathPath: async (target) => target,
  });

  const slowPromise = raceController.setForWindow(raceWin, "/slow/file.ts");
  await raceController.setForWindow(raceWin, null);
  assert.deepEqual(raceWin.calls, [""]);
  releaseSlowStat();
  await slowPromise;
  assert.deepEqual(raceWin.calls, [""], "stale slow stat result must not overwrite later clear");

  // Destroyed window never receives setRepresentedFilename.
  raceWin.destroyed = true;
  await raceController.setForWindow(raceWin, "/fast/file.ts");
  assert.deepEqual(raceWin.calls, [""]);
  raceController.forgetWindow(raceWin.id);
});

test("MAC-06: orvletEngineDockProgress aggregates determinate downloads and ignores queued-only/terminal/unknown sizes", () => {
  assert.equal(orvletEngineDockProgress(undefined), null);
  assert.equal(orvletEngineDockProgress([]), null);
  assert.equal(
    orvletEngineDockProgress([
      { phase: "queued", receivedBytes: 0, totalBytes: 1_000 },
      { phase: "completed", receivedBytes: 1_000, totalBytes: 1_000 },
      { phase: "failed", receivedBytes: 500, totalBytes: 1_000 },
      { phase: "cancelled", receivedBytes: 250, totalBytes: 1_000 },
      { phase: "paused", receivedBytes: 500, totalBytes: 1_000 },
    ]),
    null,
  );
  assert.equal(
    orvletEngineDockProgress([{ phase: "downloading", receivedBytes: 100, totalBytes: 0 }]),
    null,
  );
  assert.equal(
    orvletEngineDockProgress([{ phase: "downloading", receivedBytes: 500, totalBytes: 1_000 }]),
    0.5,
  );
  assert.equal(
    orvletEngineDockProgress([{ phase: "verifying", receivedBytes: 1_000, totalBytes: 1_000 }]),
    1,
  );
  // Aggregates active downloading/verifying bytes and clamps overshoot.
  assert.equal(
    orvletEngineDockProgress([
      { phase: "downloading", receivedBytes: 500, totalBytes: 1_000 },
      { phase: "downloading", receivedBytes: 500, totalBytes: 3_000 },
      { phase: "queued", receivedBytes: 0, totalBytes: 9_000 },
      { phase: "completed", receivedBytes: 2_000, totalBytes: 2_000 },
    ]),
    0.25,
  );
  assert.equal(
    orvletEngineDockProgress([{ phase: "downloading", receivedBytes: 5_000, totalBytes: 1_000 }]),
    1,
  );
});

test("MAC-06: createDockProgressBarProjector projects ratio, clears with -1, re-homes on close, and clears on shutdown", () => {
  const makeWin = (id: number): ProgressBarWindow & { history: number[]; destroyed: boolean } => ({
    id,
    destroyed: false,
    history: [],
    isDestroyed() {
      return this.destroyed;
    },
    setProgressBar(value: number) {
      this.history.push(value);
    },
  });

  const win1 = makeWin(10);
  const win2 = makeWin(20);
  let windows: Array<ReturnType<typeof makeWin>> = [];

  const projector = createDockProgressBarProjector({ listWindows: () => windows });

  // Download starts before window exists, then window appears.
  projector.update(0.4);
  assert.equal(projector.currentProgress(), 0.4);
  windows = [win1, win2];
  projector.onWindowCreated();
  assert.deepEqual(win1.history, [0.4]);
  assert.deepEqual(win2.history, []);

  // Identical progress update is deduplicated.
  projector.update(0.4);
  assert.deepEqual(win1.history, [0.4]);

  // Updated ratio projects onto same window.
  projector.update(0.75);
  assert.deepEqual(win1.history, [0.4, 0.75]);

  // Primary window closes -> re-homes active progress onto win2.
  win1.destroyed = true;
  windows = [win2];
  projector.onWindowClosed(win1.id);
  assert.deepEqual(win2.history, [0.75]);

  // Completion clears with -1.
  projector.update(null);
  assert.deepEqual(win2.history, [0.75, -1]);
  assert.equal(projector.currentProgress(), null);

  // Active download + explicit shutdown clear().
  projector.update(0.2);
  projector.clear();
  assert.deepEqual(win2.history, [0.75, -1, 0.2, -1]);
});

test("MAC-09: desktopPrintDocument sanitizes HTML with strict CSP, prints hidden host or sender, and guards concurrency", async () => {
  const safeHtml = prepareCspSafePrintHtml(
    '<html><head><script>alert("xss")</script></head><body><h1>Slide 1</h1><script>evil()</script></body></html>',
    "Board Deck <Q4>",
  );
  assert.ok(safeHtml.includes(PRINT_DOCUMENT_CSP));
  assert.ok(!safeHtml.includes("<script"));
  assert.ok(safeHtml.includes("<h1>Slide 1</h1>"));
  assert.ok(safeHtml.includes("<title>Board Deck &lt;Q4&gt;</title>"));

  assert.deepEqual(normalizePrintCallbackOutcome(true, ""), { success: true });
  assert.deepEqual(normalizePrintCallbackOutcome(false, "cancelled"), {
    success: false,
    cancelled: true,
  });
  assert.deepEqual(normalizePrintCallbackOutcome(false, "Printer offline"), {
    success: false,
    error: "Printer offline",
  });

  const warnings: unknown[] = [];
  const loadedUrls: string[] = [];
  let hiddenDestroyedCount = 0;
  let senderPrintCalls = 0;
  let releasePrint!: () => void;
  let holdPrint = false;

  const makeSender = (id: number): PrintableWebContents => ({
    id,
    isDestroyed: () => false,
    print(_opts, cb) {
      senderPrintCalls += 1;
      cb(true, "");
    },
  });

  let nextHiddenOutcome: [boolean, string] = [true, ""];
  const handler = createDesktopPrintDocumentHandler({
    logger: { warn: (...args) => warnings.push(args) },
    createPrintWindow: () => {
      let destroyed = false;
      const host: HiddenPrintWindow = {
        isDestroyed: () => destroyed,
        async loadURL(url: string) {
          loadedUrls.push(url);
        },
        destroy() {
          if (!destroyed) {
            destroyed = true;
            hiddenDestroyedCount += 1;
          }
        },
        webContents: {
          id: 999,
          isDestroyed: () => destroyed,
          print(opts, cb) {
            assert.deepEqual(opts, { silent: false, printBackground: true });
            const [ok, reason] = nextHiddenOutcome;
            if (holdPrint) {
              releasePrint = () => cb(ok, reason);
            } else {
              cb(ok, reason);
            }
          },
        },
      };
      return host;
    },
  });

  const sender = makeSender(42);

  // 1. HTML print uses hidden window, loads CSP-safe data URL, destroys host.
  const htmlResult = await handler(sender, {
    title: "Deck.pptx",
    html: "<div>Slide One</div><script>bad()</script>",
  });
  assert.deepEqual(htmlResult, { success: true });
  assert.equal(hiddenDestroyedCount, 1);
  assert.equal(loadedUrls.length, 1);
  const decoded = decodeURIComponent(loadedUrls[0]!.replace(/^data:text\/html;charset=utf-8,/u, ""));
  assert.ok(decoded.includes(PRINT_DOCUMENT_CSP));
  assert.ok(!decoded.includes("<script"));
  assert.ok(decoded.includes("<div>Slide One</div>"));

  // 2. Cancelled native dialog returns cancelled: true and still destroys hidden window.
  nextHiddenOutcome = [false, "cancelled"];
  const cancelResult = await handler(sender, { html: "<div>Slide</div>" });
  assert.deepEqual(cancelResult, { success: false, cancelled: true });
  assert.equal(hiddenDestroyedCount, 2);

  // 3. Omitting HTML prints the sender window directly.
  const senderResult = await handler(sender, undefined);
  assert.deepEqual(senderResult, { success: true });
  assert.equal(senderPrintCalls, 1);

  // 4. Concurrent print on same sender is rejected with print_in_progress.
  holdPrint = true;
  nextHiddenOutcome = [true, ""];
  const firstPending = handler(sender, { html: "<div>First</div>" });
  await new Promise((res) => setTimeout(res, 0));
  const secondBlocked = await handler(sender, { html: "<div>Second</div>" });
  assert.deepEqual(secondBlocked, { success: false, error: "print_in_progress" });
  releasePrint();
  assert.deepEqual(await firstPending, { success: true });
  holdPrint = false;

  // 5. Invalid/oversized HTML fails cleanly without spawning a print window.
  assert.deepEqual(await handler(sender, { html: "   " }), {
    success: false,
    error: "invalid_print_html",
  });
  assert.deepEqual(await handler(sender, { html: "a".repeat(MAX_PRINT_DOCUMENT_HTML_BYTES + 1) }), {
    success: false,
    error: "print_html_too_large",
  });
});

test("MAC-10: Edit menu roles, text context menus (editable/transcript/links), and window chrome wiring", async () => {
  const label = (id: DesktopMenuMessageId) => getDesktopMenuMessage("en-US", id);

  const edit = buildEditMenuSubmenu({
    label,
    spellCheck: { enabled: true, setEnabled: () => undefined },
    windowShortcutItem: (labelId) => ({ label: label(labelId), click: () => undefined }),
  });

  const walk = (items: readonly MenuItemConstructorOptions[]): MenuItemConstructorOptions[] =>
    items.flatMap((item) => [
      item,
      ...(Array.isArray(item.submenu) ? walk(item.submenu as MenuItemConstructorOptions[]) : []),
    ]);

  const allEditItems = walk(edit);
  const editRoles = new Set(allEditItems.map((item) => item.role).filter(Boolean));
  for (const requiredRole of [
    "undo",
    "redo",
    "cut",
    "copy",
    "paste",
    "pasteAndMatchStyle",
    "delete",
    "selectAll",
    "showSubstitutions",
    "toggleSmartQuotes",
    "toggleSmartDashes",
    "toggleTextReplacement",
    "startSpeaking",
    "stopSpeaking",
  ]) {
    assert.ok(editRoles.has(requiredRole as MenuItemConstructorOptions["role"]), `Edit menu missing role ${requiredRole}`);
  }
  assert.ok(allEditItems.every((item) => !(item.role && item.click)), "no Edit menu item sets both role and click");

  const actions: TextContextMenuActions = {
    replaceMisspelling: () => undefined,
    learnSpelling: () => undefined,
    lookUp: () => undefined,
    openLink: () => undefined,
    copyLink: () => undefined,
    copyImage: () => undefined,
    saveImage: () => undefined,
  };
  const baseParams = (overrides: Partial<TextContextMenuParams>): TextContextMenuParams => ({
    isEditable: false,
    selectionText: "",
    misspelledWord: "",
    dictionarySuggestions: [],
    linkURL: "",
    mediaType: "none",
    srcURL: "",
    hasImageContents: false,
    editFlags: {
      canUndo: true,
      canRedo: true,
      canCut: true,
      canCopy: true,
      canPaste: true,
      canDelete: true,
      canSelectAll: true,
      canEditRichly: false,
    },
    ...overrides,
  });

  // Read-only transcript selection gets Look Up, Copy, Services — no Cut/Paste/Undo/Delete.
  const transcriptMenu = buildTextContextMenuTemplate(
    baseParams({ isEditable: false, selectionText: "transformer attention" }),
    { label, actions, platform: "darwin" },
  );
  const transcriptLabels = transcriptMenu.map((item) => (item.type === "separator" ? "---" : item.label));
  assert.deepEqual(transcriptLabels, [
    "Look Up “transformer attention”",
    "---",
    "Copy",
    "---",
    "Services",
  ]);
  assert.equal(transcriptMenu.find((item) => item.label === "Copy")?.role, "copy");
  assert.equal(transcriptMenu.find((item) => item.label === "Services")?.role, "services");

  // Whitespace-only read-only selection produces an empty menu (no spurious menu on blank space).
  assert.deepEqual(
    buildTextContextMenuTemplate(baseParams({ selectionText: "   \n\t  " }), {
      label,
      actions,
      platform: "darwin",
    }),
    [],
  );

  // Editable input with blank spelling suggestions filters them out and still shows Learn Spelling.
  const editableMisspelled = buildTextContextMenuTemplate(
    baseParams({
      isEditable: true,
      misspelledWord: "teh",
      dictionarySuggestions: ["", "   ", "the"],
    }),
    { label, actions, platform: "darwin" },
  );
  assert.equal(editableMisspelled[0]?.label, "the");
  assert.equal(editableMisspelled[1]?.label, "Learn Spelling");

  // Verify window chrome guards destroyed webContents and wires popout child windows too.
  const chromeSource = await readFile(
    resolve(import.meta.dirname, "../src/main/desktopWindowChrome.ts"),
    "utf8",
  );
  assert.match(chromeSource, /export function attachNativeTextContextMenu\(/u);
  assert.match(chromeSource, /attachNativeTextContextMenu\(childWindow,/u);
  assert.match(chromeSource, /webContents\.isDestroyed\(\)/u);
});
