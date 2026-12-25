// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/composerV508Additions.test.tsx
// specs/composer-v508-draft-history-quote-paste.md and specs/prompt-suggestions.md (row 1664): the
// real composer plugins in a Lexical editor under JSDOM (cleared-draft keys and restore, prompt
// history search, rich paste, ghost text), and the pure rules (HTML to Markdown, quotes, skill
// chain admission, history merge, provider locality, task announcements).
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { act, createElement } from "react";
import { JSDOM } from "jsdom";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const DOM_GLOBALS = [
  "window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "Text", "KeyboardEvent",
  "InputEvent", "MutationObserver", "getSelection", "CustomEvent", "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame",
  "cancelAnimationFrame", "localStorage", "getComputedStyle", "DOMParser", "Event", "ClipboardEvent",
] as const;

async function withDom<T>(run: (dom: JSDOM) => Promise<T>): Promise<T> {
  const dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost", pretendToBeVisual: true });
  const prior = new Map(DOM_GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const window = dom.window as unknown as Record<string, unknown>;
  // JSDOM ships no ClipboardEvent; Lexical's plain-text handler looks it up by name.
  window.ClipboardEvent ??= class ClipboardEvent extends dom.window.Event {};
  for (const name of DOM_GLOBALS) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value:
        name === "IS_REACT_ACT_ENVIRONMENT"
          ? true
          : name === "getSelection"
            ? dom.window.getSelection.bind(dom.window)
            : name === "getComputedStyle"
              ? dom.window.getComputedStyle.bind(dom.window)
              : window[name],
    });
  }
  try {
    return await run(dom);
  } finally {
    dom.window.close();
    for (const [name, descriptor] of prior) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

const BINDINGS = {
  composerClearDraft: ["Ctrl+c"],
  composerSearchPromptHistory: ["Ctrl+r"],
  composerPastePlainText: ["CmdOrCtrl+Shift+v"],
};

async function mountComposer(dom: JSDOM, extensions: Record<string, unknown>) {
  const { createRoot } = await import("react-dom/client");
  const { LexicalComposer } = await import("@lexical/react/LexicalComposer");
  const { PlainTextPlugin } = await import("@lexical/react/LexicalPlainTextPlugin");
  const { ContentEditable } = await import("@lexical/react/LexicalContentEditable");
  const { LexicalErrorBoundary } = await import("@lexical/react/LexicalErrorBoundary");
  const { useLexicalComposerContext } = await import("@lexical/react/LexicalComposerContext");
  const { PromptHistoryPlugin } = await import("../src/LexicalChatInput.tsx");
  const { ComposerV508Plugins } = await import("../src/prompt-editor/ComposerV508Plugins.tsx");
  const { PromptMentionNode } = await import("../src/mentions/nodes/PromptMentionNode.ts");
  const lexical = await import("lexical");
  let editor: import("lexical").LexicalEditor | null = null;
  function CaptureEditor() {
    editor = useLexicalComposerContext()[0];
    return null;
  }
  const root = createRoot(document.getElementById("root")!);
  const render = (next: Record<string, unknown>) =>
    createElement(
      LexicalComposer,
      { initialConfig: { namespace: "ChatInput", nodes: [PromptMentionNode], onError: (error: Error) => { throw error; } } },
      createElement(
        "div",
        { style: { position: "relative" } },
        createElement(PlainTextPlugin, {
          contentEditable: createElement(ContentEditable, { "data-testid": "composer" }),
          ErrorBoundary: LexicalErrorBoundary,
        }),
        createElement(PromptHistoryPlugin, { entries: ["older history prompt"] }),
        createElement(ComposerV508Plugins, { extensions: { bindings: BINDINGS, ...next } }),
        createElement(CaptureEditor),
      ),
    );
  await act(async () => root.render(render(extensions)));
  const editable = document.querySelector("[contenteditable='true']") as HTMLElement;
  const text = () => editor!.getEditorState().read(() => lexical.$getRoot().getTextContent());
  // Programmatic like the composer's own fills (a user's select-all delete is a separate case below).
  const type = async (value: string) => {
    await act(async () => {
      editor!.update(
        () => {
          const paragraph = lexical.$createParagraphNode().append(lexical.$createTextNode(value));
          lexical.$getRoot().clear().append(paragraph);
          paragraph.selectEnd();
        },
        { tag: "orvlet-programmatic" },
      );
    });
  };
  const key = async (init: KeyboardEventInit, target: Element = editable) => {
    await act(async () => {
      target.dispatchEvent(new dom.window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
    });
  };
  return {
    editable, text, type, key, lexical,
    editor: () => editor!,
    rerender: async (next: Record<string, unknown>) => act(async () => root.render(render(next))),
    unmount: async () => act(async () => root.unmount()),
  };
}

test("Ctrl+C saves and clears the draft; ArrowUp restores it before prompt history; select-all delete saves text", async () => {
  await withDom(async (dom) => {
    const cleared: Array<{ text: string; withAttachments: boolean }> = [];
    let slot: string | null = null;
    const composer = await mountComposer(dom, {
      onClearDraft: (draft: { text: string; withAttachments: boolean }) => {
        cleared.push({ text: draft.text, withAttachments: draft.withAttachments });
        slot = draft.text;
      },
      restoreClearedDraft: () => {
        if (slot === null) return false;
        const value = slot;
        slot = null;
        void composer.type(value);
        return true;
      },
    });
    try {
      await composer.type("draft with an image");
      await composer.key({ key: "c", code: "KeyC", ctrlKey: true });
      assert.equal(composer.text(), "");
      assert.deepEqual(cleared, [{ text: "draft with an image", withAttachments: true }]);
      await composer.key({ key: "ArrowUp" });
      await act(async () => {});
      assert.equal(composer.text(), "draft with an image", "the cleared draft comes back first");
      // The slot is empty now: ArrowUp on an empty composer walks prompt history again.
      await composer.type("");
      await composer.key({ key: "ArrowUp" });
      assert.equal(composer.text(), "older history prompt");
      // A user edit that empties a draft of two or more characters saves its text (no attachments).
      await composer.type("select all and delete me");
      await act(async () => {
        composer.editor().update(() => composer.lexical.$getRoot().clear().append(composer.lexical.$createParagraphNode()));
      });
      assert.deepEqual(cleared.at(-1), { text: "select all and delete me", withAttachments: false });
    } finally {
      await composer.unmount();
    }
  });
});

test("Ctrl+R opens prompt-history search; Enter inserts the match unsent; Escape leaves the draft", async () => {
  await withDom(async (dom) => {
    const queries: string[] = [];
    const composer = await mountComposer(dom, {
      searchPromptHistory: (query: string) => {
        queries.push(query);
        return ["fix the login test", "fix lint", "explain the cache"].filter((entry) => entry.includes(query));
      },
    });
    try {
      await composer.type("keep this draft");
      await composer.key({ key: "r", code: "KeyR", ctrlKey: true });
      const input = document.querySelector("[aria-label='Search prompt history']") as HTMLInputElement;
      assert.ok(input, "the search box opened");
      assert.equal(document.querySelectorAll("[role='option']").length, 3);
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, "fix");
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      assert.equal(document.querySelectorAll("[role='option']").length, 2);
      await composer.key({ key: "ArrowUp" }, input);
      assert.equal(document.querySelector("[aria-selected='true']")?.textContent, "fix lint");
      await composer.key({ key: "Enter" }, input);
      assert.equal(document.querySelector("[aria-label='Search prompt history']"), null);
      assert.equal(composer.text(), "fix lint", "inserted as an editable draft; nothing was sent");
      await composer.key({ key: "r", code: "KeyR", ctrlKey: true });
      const again = document.querySelector("[aria-label='Search prompt history']") as HTMLInputElement;
      await composer.key({ key: "Escape" }, again);
      assert.equal(document.querySelector("[aria-label='Search prompt history']"), null);
      assert.equal(composer.text(), "fix lint");
      assert.ok(queries.includes("fix"));
    } finally {
      await composer.unmount();
    }
  });
});

test("rich paste keeps links as Markdown; files and link-less HTML are left to the other handlers", async () => {
  await withDom(async (dom) => {
    const composer = await mountComposer(dom, {});
    const paste = async (types: Record<string, string>, files = 0) => {
      const event = new dom.window.Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          getData: (type: string) => types[type] ?? "",
          items: files ? [{ kind: "file" }] : [],
          files: { length: files },
        },
      });
      await act(async () => {
        composer.editable.dispatchEvent(event);
      });
      return event.defaultPrevented;
    };
    try {
      await composer.type("");
      const handled = await paste({
        "text/html": `<p>See <a href="https://example.com/docs?a=1">the docs</a> and <a href="javascript:alert(1)">this</a>.</p><script>bad()</script><ul><li>one</li><li>two</li></ul>`,
        "text/plain": "See the docs and this.",
      });
      assert.equal(handled, true);
      assert.equal(composer.text(), "See [the docs](https://example.com/docs?a=1) and this.\n\n- one\n- two");
      // Without a link, or with files, the plugin does nothing (the editor's plain paste and the
      // attachment handler keep those cases).
      await composer.type("");
      await paste({ "text/html": "<p>no links here</p>", "text/plain": "no links here" }).catch(() => undefined);
      assert.doesNotMatch(composer.text(), /\]\(/u);
      await composer.type("");
      await paste({ "text/html": "<a href='https://x.test'>x</a>" }, 1).catch(() => undefined);
      assert.doesNotMatch(composer.text(), /x\.test/u, "files keep the attachment path");
    } finally {
      await composer.unmount();
    }
  });
});

test("ghost text shows in the empty composer; Tab inserts it unsent; Escape dismisses", async () => {
  await withDom(async (dom) => {
    const events: string[] = [];
    const suggestion = { text: "Run the tests again", onAccept: () => events.push("accept"), onDismiss: () => events.push("dismiss") };
    const composer = await mountComposer(dom, { ghostSuggestion: suggestion });
    try {
      assert.match(document.querySelector("[data-testid='composer-ghost-suggestion']")?.textContent ?? "", /Run the tests again/u);
      assert.match(composer.editable.getAttribute("aria-description") ?? "", /Suggested next prompt: Run the tests again/u);
      await composer.key({ key: "Tab" });
      assert.equal(composer.text(), "Run the tests again");
      assert.deepEqual(events, ["accept"]);
      assert.equal(document.querySelector("[data-testid='composer-ghost-suggestion']"), null, "hidden once the composer has text");
      await composer.type("");
      await composer.key({ key: "Escape" });
      assert.deepEqual(events, ["accept", "dismiss"]);
      // Typing hides it without a request of its own (the composer's emptiness gate owns admission).
      await composer.type("my own words");
      assert.equal(document.querySelector("[data-testid='composer-ghost-suggestion']"), null);
      await composer.rerender({ ghostSuggestion: null });
      await composer.type("");
      await composer.key({ key: "Tab" });
      assert.equal(composer.text(), "", "Tab without a suggestion keeps its meaning");
    } finally {
      await composer.unmount();
    }
  });
});

test("pure rules: HTML conversion, quotes, skill chain, history merge, provider locality, announcements", async () => {
  await withDom(async () => {
    const { htmlPasteToMarkdown, buildQuoteMarkdown, HTML_PASTE_MAX_CHARS } = await import("../src/lib/htmlPasteToMarkdown.ts");
    assert.equal(htmlPasteToMarkdown(`<a href="mailto:a@b.test">mail [me]</a><span hidden>secret</span>`), "[mail \\[me\\]](mailto:a@b.test)");
    assert.equal(htmlPasteToMarkdown(`<a href="https://a.test/x y">x</a>`), "[x](https://a.test/x%20y)");
    assert.equal(htmlPasteToMarkdown(`<a href="https://a.test">x</a>${"y".repeat(HTML_PASTE_MAX_CHARS)}`), null, "too large pastes plain");
    assert.equal(
      buildQuoteMarkdown("first line\n\nthird", { sessionId: "sess_1", rowId: 12 }),
      "> first line\n>\n> third\n\n[Quoted reply](task://sess_1#row-12)\n\n",
    );
    const { parseMentionMarkdown } = await import("../src/mentions/mentionMarkdown.ts");
    assert.deepEqual(
      parseMentionMarkdown("> hi\n\n[Quoted reply](task://sess_1#row-12)").filter((part) => part.type === "quote"),
      [{ type: "quote", label: "Quoted reply", sessionId: "sess_1", rowId: 12 }],
    );
  });
  const { skillChainAdmission, TOO_MANY_SKILLS_MESSAGE } = await import("../src/prompt-editor/skillChain.ts");
  assert.equal(skillChainAdmission(["a", "b"], "c"), "ok");
  assert.equal(skillChainAdmission(["a", "b"], "A"), "duplicate");
  assert.equal(skillChainAdmission(["a", "b", "c", "d", "e", "f"], "g"), "limit");
  assert.equal(TOO_MANY_SKILLS_MESSAGE, "At most six skills can be used in one message.");

  const { mergePromptHistorySearch, recordPromptSentThisRun } = await import("../src/v4/composer/useComposerV508.ts");
  recordPromptSentThisRun("fix from this run");
  assert.deepEqual(mergePromptHistorySearch("FIX", ["fix saved", "fix from this run", "other"]), ["fix from this run", "fix saved"]);
  const { searchSavedPromptHistory, persistPromptHistoryEntries } = await import("../src/lib/promptHistoryStorage.ts");
  const store = new Map<string, string>();
  const storage = {
    get length() { return store.size; },
    key: (index: number) => [...store.keys()][index] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  };
  persistPromptHistoryEntries("/other", ["fix other old", "fix other new"], storage);
  persistPromptHistoryEntries("/here", ["fix here old", "unrelated", "fix here new"], storage);
  assert.deepEqual(searchSavedPromptHistory("/here", "fix", storage), ["fix here new", "fix here old", "fix other new", "fix other old"]);

  const { isLocalModelProvider, resolvePromptSuggestionSettings } = await import("../src/v4/composer/promptSuggestions.ts");
  const providers = [
    { providerId: "local", effectiveConfig: { api: { baseUrl: "http://127.0.0.1:8080/v1" } } },
    { providerId: "cloud", effectiveConfig: { api: { baseUrl: "https://api.example.com/v1" } } },
    { providerId: "apple", templateId: "apple-foundation-models", effectiveConfig: {} },
  ];
  assert.equal(isLocalModelProvider(providers, "local"), true);
  assert.equal(isLocalModelProvider(providers, "cloud"), false);
  assert.equal(isLocalModelProvider(providers, "apple"), true);
  assert.equal(isLocalModelProvider(providers, "missing"), false);
  assert.equal(isLocalModelProvider(null, "local"), false);
  assert.deepEqual(resolvePromptSuggestionSettings({ nextPrompt: true }), { projectFiles: true, connectedApps: true, nextPrompt: true, nextPromptCloud: false, webPages: true });

  const { collectTaskStatusAnnouncements } = await import("../src/lib/taskStatusAnnouncements.ts");
  const memory = new Map();
  const index = (sessions: object[]) => [{ workspacePath: "/w", sessions } as never];
  collectTaskStatusAnnouncements(memory, index([{ sessionId: "a", title: "Task", phase: "completedSuccess" }]));
  assert.deepEqual(collectTaskStatusAnnouncements(memory, index([{ sessionId: "a", title: "Task", phase: "prewarming" }])), []);
  assert.deepEqual(collectTaskStatusAnnouncements(memory, index([{ sessionId: "a", title: "Task", phase: "running" }])), [{ kind: "working", title: "Task" }]);
  assert.deepEqual(
    collectTaskStatusAnnouncements(memory, index([{ sessionId: "a", title: "Task", phase: "running", pendingInteraction: { interactionId: "p", kind: "permission", toolName: "ExitPlanMode" } }])),
    [{ kind: "plan", title: "Task" }],
  );
  // The agent delivers plan approval as a question interaction (product projection) — still a plan.
  assert.deepEqual(
    collectTaskStatusAnnouncements(memory, index([{ sessionId: "a", title: "Task", phase: "running", pendingInteraction: { interactionId: "q", kind: "userInput", toolName: "ExitPlanMode" } }])),
    [{ kind: "plan", title: "Task" }],
  );
  assert.deepEqual(
    collectTaskStatusAnnouncements(memory, index([{ sessionId: "a", title: "Task", phase: "running", pendingInteraction: { interactionId: "r", kind: "userInput", toolName: "AskUserQuestion" } }])),
    [{ kind: "question", title: "Task" }],
  );
});
