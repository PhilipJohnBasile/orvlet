// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/editorAddons1610.test.tsx
// Rows 1610/1612 renderer side (specs/cross-editor-compatibility.md, "Open VSX declarative
// add-ons", "Editor add-on owner"; specs/file-editor.md, "Installed TextMate grammars"): the
// TextMate tokenizer reduces scopes to Orvlet syntax families, the worker protocol is validated,
// the import panel's Open VSX review shows the license and saves/installs only checked items
// through their owners, and the installed list chooses the file icon theme explicitly. All
// fixtures are original test data.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ContextualClipInput } from "@orvlet/shared";
import { SYNTAX_FAMILIES, type EditorAddon, type EditorAddonList } from "@orvlet/shared/editor-addons";
import type { OpenVsxAddonPackage } from "@orvlet/shared/open-vsx";
import { createTextMateTokenizer, TEXTMATE_MAX_LINE_LENGTH } from "../src/file-editor/codemirror/textMateTokenize.js";
import { parseTextMateRequest, parseTextMateResponse } from "../src/file-editor/codemirror/textMateProtocol.js";
import { CrossEditorImportPanelView } from "../src/settings/CrossEditorImportPanel.js";
import { InstalledEditorAddonsView } from "../src/settings/InstalledEditorAddons.js";
import { testDom } from "./domGlobals.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

const GRAMMAR = {
  scopeName: "source.quill",
  patterns: [
    { match: "--.*$", name: "comment.line.double-dash.quill" },
    { match: "\\b(when|then)\\b", name: "keyword.control.quill" },
    { match: "\\b\\d+\\b", name: "constant.numeric.quill" },
    { begin: "\"", end: "\"", name: "string.quoted.double.quill", patterns: [{ match: "\\\\.", name: "constant.character.escape.quill" }] },
    { match: "\\b([a-z]+)(?=\\()", captures: { 1: { name: "entity.name.function.quill" } } },
  ],
};

function spansOf(text: string, spans: number[]) {
  const out: [string, string][] = [];
  for (let index = 0; index < spans.length; index += 3)
    out.push([text.slice(spans[index]!, spans[index + 1]!), SYNTAX_FAMILIES[spans[index + 2]!]!]);
  return out;
}

test("the TextMate tokenizer maps scopes to Orvlet syntax families, across lines and with begin/end state", () => {
  const tokenizer = createTextMateTokenizer(GRAMMAR);
  const text = 'when 42 then go(1) -- note\n"a\\n\nb" then';
  const spans = spansOf(text, tokenizer.tokenize(text));
  assert.deepEqual(spans, [
    ["when", "keyword"],
    ["42", "value"],
    ["then", "keyword"],
    ["go", "function"],
    ["1", "value"],
    ["-- note", "comment"],
    ['"a', "string"],
    ["\\n", "string-special"],
    ['b"', "string"],
    ["then", "keyword"],
  ]);
  const long = `${"x".repeat(TEXTMATE_MAX_LINE_LENGTH + 1)} when\nwhen`;
  assert.deepEqual(spansOf(long, tokenizer.tokenize(long)), [["when", "keyword"]], "an overlong line stays plain");
});

test("the worker protocol is validated both ways", () => {
  assert.ok(parseTextMateRequest({ type: "load", grammar: GRAMMAR }));
  assert.equal(parseTextMateRequest({ type: "load", grammar: { patterns: [] } }), null);
  assert.equal(parseTextMateRequest({ type: "tokenize", version: -1, text: "" }), null);
  assert.equal(parseTextMateRequest({ type: "eval", code: "1" }), null);
  assert.ok(parseTextMateResponse({ type: "tokens", version: 1, spans: [0, 2, 0] }));
  assert.equal(parseTextMateResponse({ type: "tokens", version: 1, spans: [0, 2, SYNTAX_FAMILIES.length] }), null);
  assert.equal(parseTextMateResponse({ type: "tokens", version: 1, spans: [0, 2] }), null);
});

test("the editor extension marks tokens for the current version only and falls back when the worker stalls", async () => {
  const { EditorState } = await import("@codemirror/state");
  const { EditorView } = await import("@codemirror/view");
  const { textMateHighlighting } = await import("../src/file-editor/codemirror/textMateHighlighting.js");
  const tokenizer = createTextMateTokenizer(GRAMMAR);
  const posted: { type: string; version?: number }[] = [];
  let listener: ((event: MessageEvent) => void) | null = null;
  let terminated = 0;
  const worker = {
    postMessage(message: { type: string; version?: number; text?: string }) {
      posted.push({ type: message.type, ...(message.version !== undefined ? { version: message.version } : {}) });
      if (message.type === "tokenize") {
        const spans = tokenizer.tokenize(message.text ?? "");
        setTimeout(() => listener?.({ data: { type: "tokens", version: message.version, spans } } as MessageEvent), 0);
      }
    },
    addEventListener(type: string, handler: (event: never) => void) {
      if (type === "message") listener = handler as (event: MessageEvent) => void;
    },
    terminate() {
      terminated += 1;
    },
  };
  const parent = testDom.window.document.createElement("div");
  testDom.window.document.body.append(parent);
  const view = new EditorView({
    state: EditorState.create({ doc: "when 1", extensions: [textMateHighlighting({ grammar: GRAMMAR, createWorker: () => worker })] }),
    parent,
  });
  try {
    await pause();
    await pause();
    assert.equal(posted[0]?.type, "load");
    assert.equal(parent.querySelector(".cm-tm-keyword")?.textContent, "when");
    assert.equal(parent.querySelector(".cm-tm-value")?.textContent, "1");
    // A stale result (older version) is dropped.
    listener!({ data: { type: "tokens", version: 99, spans: [0, 4, SYNTAX_FAMILIES.indexOf("comment")] } } as MessageEvent);
    await pause();
    assert.equal(parent.querySelector(".cm-tm-comment"), null);
  } finally {
    view.destroy();
    parent.remove();
  }
  assert.equal(terminated, 1, "the worker ends with the view");

  // A worker that reports failure stops highlighting and asks the view to fall back.
  const reasons: string[] = [];
  const failing = {
    postMessage(message: { type: string }) {
      if (message.type === "load") setTimeout(() => failingListener?.({ data: { type: "failed", message: "bad grammar" } } as MessageEvent), 0);
    },
    addEventListener(type: string, handler: (event: never) => void) {
      if (type === "message") failingListener = handler as (event: MessageEvent) => void;
    },
    terminate() {},
  };
  let failingListener: ((event: MessageEvent) => void) | null = null;
  const parent2 = testDom.window.document.createElement("div");
  testDom.window.document.body.append(parent2);
  const view2 = new EditorView({
    state: EditorState.create({
      doc: "when",
      extensions: [textMateHighlighting({ grammar: GRAMMAR, createWorker: () => failing, onUnavailable: (reason) => reasons.push(reason) })],
    }),
    parent: parent2,
  });
  try {
    await pause();
    assert.deepEqual(reasons, ["bad grammar"]);
  } finally {
    view2.destroy();
    parent2.remove();
  }
});

const SVG64 =Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>').toString("base64");

const PACKAGE: OpenVsxAddonPackage = {
  detail: {
    namespace: "fixture-ns",
    name: "quill-kit",
    version: "0.4.0",
    displayName: "Quill Kit",
    license: "MIT",
    deprecated: false,
    verified: false,
    categories: [],
    downloadable: true,
  },
  themes: [],
  skipped: [],
  notRead: ["extension code"],
  languages: [{ id: "quill", aliases: ["Quill"], extensions: [".quill"] }],
  grammars: [{ language: "quill", scopeName: "source.quill", entryPath: "extension/q.tmLanguage.json", text: JSON.stringify(GRAMMAR) }],
  iconThemes: [
    {
      id: "quill-icons",
      label: "Quill Icons",
      entryPath: "extension/icons.json",
      text: JSON.stringify({ iconDefinitions: { f: { iconPath: "./f.svg" } }, file: "f" }),
      images: { "extension/f.svg": { base64: SVG64, bytes: 60 } },
    },
  ],
  snippets: [{ language: "quill", entryPath: "extension/s.json", text: JSON.stringify({ Block: { prefix: "qb", body: "when ${1:x}" } }) }],
  keybindings: [{ key: "ctrl+shift+p", mac: "cmd+shift+p", command: "workbench.action.showCommands" }],
};

test("import panel: an Open VSX package is reviewed with its license, then only checked items save or install", async () => {
  const doc = testDom.window.document;
  const container = doc.getElementById("root")!;
  const root = createRoot(container);
  const calls: string[] = [];
  const savedClips: ContextualClipInput[] = [];
  const installed: EditorAddon[] = [];
  const applied: string[] = [];
  const button = (id: string) => doc.querySelector<HTMLButtonElement>(`[data-testid='${id}']`)!;
  try {
    await act(async () =>
      root.render(
        <CrossEditorImportPanelView
          onPickFile={async () => null}
          loadImportContext={async () => ({ existingClipTitles: [], effectiveBindings: {} })}
          onSaveClips={async (clips) => {
            savedClips.push(...clips);
            return Object.fromEntries(clips.map((clip) => [clip.title, { ok: true }]));
          }}
          onApplyKeybindings={async (items) => {
            applied.push(...items.map((item) => item.keybinding!.binding));
            return Object.fromEntries(items.map((item) => [item.id, { ok: true }]));
          }}
          openVsx={{
            service: {
              searchOpenVsxAddons: async (request) => {
                calls.push(`search:${request.kind}:${request.query}`);
                return {
                  listings: [{ namespace: "fixture-ns", name: "quill-kit", version: "0.4.0", deprecated: false, verified: false }],
                  skipped: 0,
                  totalSize: 1,
                  offset: 0,
                };
              },
              fetchOpenVsxAddonPackage: async (request) => {
                calls.push(`get:${request.namespace}.${request.name}`);
                return PACKAGE;
              },
            },
            loadReviewContext: async () => ({ existingClipTitles: [], effectiveBindings: {} }),
          }}
          onInstallAddons={async (items) => {
            installed.push(...items.map((item) => item.addon!));
            return Object.fromEntries(items.map((item) => [item.id, { ok: true, message: "Installed." }]));
          }}
        />,
      ),
    );
    await act(async () => pause());
    assert.deepEqual(calls, [], "rendering contacts nothing");

    await act(async () => {
      const kind = doc.querySelector<HTMLButtonElement>("[data-testid='open-vsx-addons-kind']")!;
      kind.focus();
      kind.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await pause();
    });
    const languagesOption = [...doc.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) =>
      /Languages and syntax grammars/u.test(entry.textContent ?? ""),
    );
    assert.ok(languagesOption, "languages option renders");
    await act(async () => {
      languagesOption.click();
      await pause();
    });
    await act(async () => {
      const field = doc.querySelector<HTMLInputElement>("[data-testid='open-vsx-addons-input']")!;
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(field, "quill");
      field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => button("open-vsx-addons-submit").click());
    await act(async () => pause());
    assert.deepEqual(calls, ["search:languages:quill"]);
    await act(async () => button("open-vsx-addons-review").click());
    await act(async () => pause());
    assert.deepEqual(calls, ["search:languages:quill", "get:fixture-ns.quill-kit"]);

    const report = doc.querySelector("[data-testid='cross-editor-import-report']")?.textContent ?? "";
    assert.match(report, /From Open VSX fixture-ns\.quill-kit v0\.4\.0\. License: MIT\./u);
    assert.match(report, /Quill grammar \(source\.quill\)/u);
    assert.match(report, /Quill Icons file icons/u);
    assert.match(report, /Never extracted or run: extension code/u);
    assert.equal(savedClips.length + installed.length + applied.length, 0, "nothing is saved before Apply");

    // Uncheck the icon theme: only checked items are applied.
    await act(async () => {
      doc.querySelector<HTMLInputElement>("input[aria-label='Import Quill Icons file icons']")!.click();
    });
    await act(async () => button("cross-editor-import-apply").click());
    await act(async () => pause());
    assert.deepEqual(savedClips.map((clip) => [clip.title, clip.language, clip.executeOnTerminalInsert]), [["Block", "quill", false]]);
    assert.deepEqual(applied, ["CmdOrCtrl+Shift+p"]);
    assert.deepEqual(installed.map((addon) => [addon.kind, addon.id, addon.provenance.license]), [
      ["grammar", "fixture-ns.quill-kit:source.quill", "MIT"],
    ]);
    assert.match(container.textContent ?? "", /Installed\./u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("installed add-ons: listed with license; the file icon theme changes only on an explicit choice; Remove removes", async () => {
  const doc = testDom.window.document;
  const container = doc.getElementById("root")!;
  const root = createRoot(container);
  const calls: string[] = [];
  let list: EditorAddonList = {
    addons: [
      {
        id: "ns.kit:source.quill",
        kind: "grammar",
        label: "Quill",
        provenance: { source: "open-vsx", packageId: "ns.kit", version: "1.0.0", publisher: "ns", license: "MIT" },
        languageId: "quill",
        extensions: [".quill"],
        filenames: [],
        scopeName: "source.quill",
      },
      {
        id: "ns.kit:icons",
        kind: "icon-theme",
        label: "Quill Icons",
        provenance: { source: "open-vsx", packageId: "ns.kit", version: "1.0.0", publisher: "ns" },
        iconCount: 1,
      },
    ],
  };
  const service = {
    listEditorAddons: async () => {
      calls.push("list");
      return list;
    },
    readEditorAddon: async ({ id }: { id: string }) => {
      calls.push(`read:${id}`);
      return {
        kind: "icon-theme",
        id,
        label: "Quill Icons",
        icons: { f: `data:image/svg+xml;base64,${SVG64}` },
        associations: { file: "f" },
        provenance: { source: "open-vsx" },
      } as EditorAddon;
    },
    setActiveFileIconTheme: async ({ id }: { id: string | null }) => {
      calls.push(`activate:${id}`);
      list = { ...list, ...(id ? { activeIconThemeId: id } : {}) };
      return list;
    },
    removeEditorAddon: async ({ id }: { id: string }) => {
      calls.push(`remove:${id}`);
      list = { addons: list.addons.filter((addon) => addon.id !== id) };
      return list;
    },
  };
  try {
    await act(async () => root.render(<InstalledEditorAddonsView service={service} />));
    await act(async () => pause());
    const text = container.textContent ?? "";
    assert.match(text, /Quill syntax \(\.quill\)/u);
    assert.match(text, /Open VSX ns\.kit · v1\.0\.0 · by ns · License: MIT/u);
    assert.match(text, /Quill Icons file icons \(1\) *Open VSX ns\.kit · v1\.0\.0 · by ns · License not stated by the source/u);
    assert.ok(!calls.some((call) => call.startsWith("activate")), "listing activates nothing");
    await act(async () => {
      const trigger = doc.querySelector<HTMLButtonElement>("[data-testid='installed-editor-addons-icon-theme']")!;
      trigger.focus();
      trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await pause();
    });
    const iconOption = [...doc.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) =>
      /Quill Icons/u.test(entry.textContent ?? ""),
    );
    assert.ok(iconOption, "icon theme option renders");
    await act(async () => {
      iconOption.click();
      await pause();
    });
    await act(async () => pause());
    assert.ok(calls.includes("activate:ns.kit:icons"));
    assert.ok(calls.includes("read:ns.kit:icons"), "the chosen theme's icons are read once");
    assert.match(container.textContent ?? "", /In use/u);
    await act(async () => doc.querySelector<HTMLButtonElement>("[data-testid='installed-editor-addon-remove']")!.click());
    await act(async () => pause());
    assert.ok(calls.includes("remove:ns.kit:source.quill"));
    assert.equal(doc.querySelectorAll("[data-testid='installed-editor-addon']").length, 1);
  } finally {
    await act(async () => root.unmount());
  }
});
