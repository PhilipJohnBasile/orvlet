// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-large-paste.row1912.test.tsx
// Row 1912 (specs/tui.md, "Large paste placeholders"): pasting a very large block into the prompt leaves a
// compact placeholder with its size, several pastes keep distinct placeholders, and the full text is what
// is sent.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import {
  collapseLargePaste,
  createPastePlaceholderStore,
  expandPastePlaceholders,
  LARGE_PASTE_MIN_CHARS,
} from "../src/app-paste-placeholders.ts";
import type { TuiOptions } from "../src/types.ts";
import { waitForFrameWhere } from "./support/frame-wait.ts";

test("only a single large insertion collapses; typing and small pastes do not", () => {
  const store = createPastePlaceholderStore();
  assert.equal(collapseLargePaste("", "hello", store), "hello");
  assert.equal(collapseLargePaste("hello", "hello world", store), "hello world");
  const big = "x".repeat(LARGE_PASTE_MIN_CHARS - 1);
  assert.equal(collapseLargePaste("a ", `a ${big}`, store), `a ${big}`);
  assert.equal(store.entries.size, 0);
});

test("a large paste becomes a sized placeholder, each paste its own, and expands in place", () => {
  const store = createPastePlaceholderStore();
  const one = "alpha\n".repeat(400);
  const two = "beta ".repeat(500);
  const first = collapseLargePaste("see ", `see ${one} tail`.replace(" tail", ""), store);
  assert.match(first, /^see \[Pasted text #1: 2,400 chars, 401 lines\]$/u);
  // The second paste carries its own text (the connecting words came with it in one edit).
  const second = collapseLargePaste(first, `${first}${two}`, store);
  assert.match(second, /^see \[Pasted text #1: 2,400 chars, 401 lines\]\[Pasted text #2: 2,500 chars\]$/u);
  assert.equal(expandPastePlaceholders(second, store), `see ${one}${two}`);
  // A placeholder-lookalike the user typed is not expanded.
  assert.equal(expandPastePlaceholders("[Pasted text #9: 5 chars]", store), "[Pasted text #9: 5 chars]");
  // Emptying the draft forgets the pastes.
  assert.equal(collapseLargePaste(second, "", store), "");
  assert.equal(store.entries.size, 0);
  assert.equal(collapseLargePaste("", `again ${one}`, store).includes("#1:"), true);
});

test("a `$` in pasted text survives expansion literally", () => {
  const store = createPastePlaceholderStore();
  const pasted = "price $& $1 $$ ".repeat(100);
  const draft = collapseLargePaste("", pasted, store);
  assert.equal(expandPastePlaceholders(draft, store), pasted);
});

test("pasting into the real prompt shows a placeholder and sends the full text", async () => {
  const sent: string[] = [];
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdout: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    submitPrompt: async (input) => {
      sent.push(typeof input === "string" ? input : input.text);
      return { response: "Received." };
    },
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ kind: "empty" as const }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 110, height: 36 },
  );
  const frameWhere = (predicate: (frame: string) => boolean) =>
    waitForFrameWhere({
      step: async () => {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
        await setup.renderOnce();
      },
      capture: () => setup.captureCharFrame(),
      predicate,
    });
  try {
    const pasted = Array.from({ length: 300 }, (_, line) => `line ${line} of the pasted log`).join("\n");
    await act(async () => {
      await setup.mockInput.pasteBracketedText(pasted);
    });
    const frame = await frameWhere((text) => text.includes("[Pasted text #1:"));
    assert.match(frame, /\[Pasted text #1: [\d,]+ chars, 300 lines\]/u);
    assert.doesNotMatch(frame, /line 150 of the pasted log/u);
    await act(async () => {
      setup.mockInput.pressEnter();
    });
    await frameWhere(() => sent.length === 1);
    assert.equal(sent[0], pasted);
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});
