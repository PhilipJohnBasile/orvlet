// The textarea dictation target's deferred caret never overrides a newer selection or edit
// (specs/voice-input.md, "Inserting text").
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/textareaDictationCaret.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { DictationTarget } from "../src/lib/dictationInsertion.js";
import { useTextareaDictationTarget } from "../src/hooks/useTextareaDictationTarget.js";

const nextFrame = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

async function mount(initial: string) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let target: DictationTarget | null = null;
  function Field() {
    const ref = useRef<HTMLTextAreaElement | null>(null);
    const [text, setText] = useState(initial);
    target = useTextareaDictationTarget(ref, setText, 4000);
    return createElement("textarea", { ref, value: text, onChange: (event: { target: { value: string } }) => setText(event.target.value) });
  }
  await act(async () => root.render(createElement(Field)));
  const field = container.querySelector("textarea")!;
  return { field, target: target!, unmount: () => act(async () => root.unmount()) };
}

test("each write places the caret after the inserted text on the next frame", async () => {
  const { field, target, unmount } = await mount("hello world");
  try {
    field.setSelectionRange(5, 5);
    target.begin();
    await act(async () => target.update("there"));
    await act(nextFrame);
    assert.equal(field.value, "hello there world");
    assert.equal(field.selectionStart, 11);
    assert.equal(field.selectionEnd, 11);
  } finally {
    await unmount();
  }
});

test("a selection made before the deferred caret runs is kept", async () => {
  const { field, target, unmount } = await mount("abcdef");
  try {
    field.setSelectionRange(6, 6);
    target.begin();
    await act(async () => target.update("x"));
    // Cancel restores the text and schedules the caret at the anchor; a range selected right after wins.
    await act(async () => target.revert());
    field.setSelectionRange(0, 2);
    await act(nextFrame);
    assert.equal(field.value, "abcdef");
    assert.deepEqual([field.selectionStart, field.selectionEnd], [0, 2]);
  } finally {
    await unmount();
  }
});

test("an edit made before the deferred caret runs keeps the user's caret", async () => {
  const { field, target, unmount } = await mount("abc");
  try {
    field.setSelectionRange(3, 3);
    target.begin();
    await act(async () => target.update("d"));
    field.value = "Xabc d";
    field.setSelectionRange(1, 1);
    await act(nextFrame);
    assert.deepEqual([field.selectionStart, field.selectionEnd], [1, 1]);
  } finally {
    await unmount();
  }
});
