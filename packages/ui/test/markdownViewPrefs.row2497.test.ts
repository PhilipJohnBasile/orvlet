// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/markdownViewPrefs.row2497.test.ts
// Row 2497: the Rendered/Raw choice is remembered per file, and the toggle shortcut is a rebindable command.
import assert from "node:assert/strict";
import test from "node:test";
import { SHORTCUT_COMMANDS } from "@orvlet/shared";
import { addMarkdownViewToggleListener, otherMarkdownViewMode, readMarkdownViewMode, rememberMarkdownViewMode, requestMarkdownViewToggle } from "../src/markdownViewPrefs.js";
import enUS from "../src/i18n/locales/en-US.js";

function memoryStorage() {
  const data = new Map<string, string>();
  return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => void data.set(key, value) };
}

test("the choice is remembered per file and survives a new reader", () => {
  const storage = memoryStorage();
  assert.equal(readMarkdownViewMode("/a/README.md", storage), undefined);
  rememberMarkdownViewMode("/a/README.md", "code", storage);
  rememberMarkdownViewMode("/a/NOTES.md", "preview", storage);
  assert.equal(readMarkdownViewMode("/a/README.md", storage), "code");
  assert.equal(readMarkdownViewMode("/a/NOTES.md", storage), "preview");
  assert.equal(readMarkdownViewMode(undefined, storage), undefined);
  rememberMarkdownViewMode("/a/README.md", "preview", storage);
  assert.equal(readMarkdownViewMode("/a/README.md", storage), "preview");
  assert.equal(otherMarkdownViewMode("preview"), "code");
  assert.equal(otherMarkdownViewMode("code"), "preview");
});

test("corrupt storage reads as no choice and the oldest entries are dropped past the cap", () => {
  const broken = { getItem: () => "{not json" };
  assert.equal(readMarkdownViewMode("/x.md", broken), undefined);
  const storage = memoryStorage();
  for (let index = 0; index < 230; index += 1) rememberMarkdownViewMode(`/f${index}.md`, "code", storage);
  assert.equal(readMarkdownViewMode("/f0.md", storage), undefined);
  assert.equal(readMarkdownViewMode("/f229.md", storage), "code");
});

test("toggleMarkdownView is a rebindable window command with an English label, and the request reaches a listener", () => {
  const command = SHORTCUT_COMMANDS.find((entry: { id: string }) => entry.id === "toggleMarkdownView");
  assert.ok(command);
  assert.equal(command.channel, "window");
  assert.ok((enUS as Record<string, string>)["settings.shortcuts.command.toggleMarkdownView"]);
  const target = new EventTarget();
  const globalWindow = globalThis as unknown as { window?: unknown };
  const previous = globalWindow.window;
  globalWindow.window = Object.assign(target, { localStorage: undefined });
  try {
    let calls = 0;
    const stop = addMarkdownViewToggleListener(() => (calls += 1));
    requestMarkdownViewToggle();
    requestMarkdownViewToggle();
    stop();
    requestMarkdownViewToggle();
    assert.equal(calls, 2);
  } finally {
    globalWindow.window = previous;
  }
});
