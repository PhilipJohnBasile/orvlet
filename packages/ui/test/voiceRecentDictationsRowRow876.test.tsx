// Row 876: the Settings → Voice history makes a past dictation reusable as text and lets the user
// clear the Main-owned in-memory list without persisting either transcript or audio.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { VoiceRecentDictation } from "@orvlet/shared";
import { VoiceRecordingsSubsection } from "../src/settings/VoiceRecordingsRow.js";

test("recent dictations can be copied for reuse and the memory-only history can be cleared", async () => {
  const first: VoiceRecentDictation = {
    id: "dictation-1",
    timestamp: new Date(2026, 8, 30, 9, 15).getTime(),
    text: "Deploy Orvlet after reviewing the release notes.",
    durationSeconds: 4.2,
  };
  const second: VoiceRecentDictation = {
    id: "dictation-2",
    timestamp: new Date(2026, 8, 30, 9, 12).getTime(),
    text: "Check Kubernetes health before scaling.",
    durationSeconds: 3.1,
  };
  const copied: string[] = [];
  const previousClipboard = Object.getOwnPropertyDescriptor(testDom.window.navigator, "clipboard");
  Object.defineProperty(testDom.window.navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: (text: string) => {
        copied.push(text);
        // Keep this focused test on the selected entry sent to the clipboard. The component's
        // subsequent toast has its own separately tested announcement/notification lifecycle.
        return new Promise<void>(() => {});
      },
    },
  });

  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let cleared = 0;
  try {
    await act(async () =>
      root.render(
        <VoiceRecordingsSubsection recordings={[first, second]} onClear={() => { cleared += 1; }} />,
      ),
    );

    const copyButtons = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Copy transcript"]')];
    assert.equal(copyButtons.length, 2);
    assert.match(container.textContent ?? "", /Audio is never kept/u);
    assert.match(container.textContent ?? "", /Deploy Orvlet after reviewing the release notes\./u);
    assert.match(container.textContent ?? "", /Check Kubernetes health before scaling\./u);

    await act(async () => {
      copyButtons[1]!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    assert.deepEqual(copied, [second.text], "the selected entry's transcript is placed on the clipboard");

    const clearButton = container.querySelector<HTMLButtonElement>('button[aria-label="Clear recent dictation history"]');
    assert.ok(clearButton);
    await act(async () => clearButton.click());
    assert.equal(cleared, 1);
  } finally {
    await act(async () => root.unmount());
    if (previousClipboard) Object.defineProperty(testDom.window.navigator, "clipboard", previousClipboard);
    else Reflect.deleteProperty(testDom.window.navigator, "clipboard");
  }
});
